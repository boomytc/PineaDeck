//! 内置纯 Rust 跨平台主机遥测采集服务（`sys_monitor`）。
//!
//! 产出的 JSON 快照与板端 `plugins/sys_monitor/board/client.py`、`ui.py`
//! 以及插件前端 `plugins/sys_monitor/ui/src/telemetry.ts` 100% 兼容。

use std::collections::{BTreeMap, HashMap};
use std::net::IpAddr;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use pinea_device::endpoints::{
    DEFAULT_IGNORED_IP_PREFIXES, DEFAULT_IGNORED_NIC_PREFIXES, DEFAULT_PREFERRED_NIC_PREFIXES,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use starship_battery::units::ratio::percent as ratio_percent;
use starship_battery::{Manager as BatteryManager, State as BatteryState};
use sysinfo::{Components, Disks, Networks, System};
use tokio::sync::Notify;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// CPU 温度传感器关键词优先列表（小写匹配）。
const CPU_TEMP_LABEL_KEYWORDS: &[&str] = &[
    "coretemp",
    "k10temp",
    "cpu",
    "soc",
    "zenpower",
    "acpitz",
    "tctl",
    "package",
    "peci",
    "tdie",
];

/// `sys_monitor` 可热更新的采样配置。
#[derive(Debug, Clone, PartialEq)]
pub struct SysMonitorSettings {
    pub interval_s: f64,
    pub host_label: String,
    pub preferred_nic_prefixes: Vec<String>,
    pub ignored_nic_prefixes: Vec<String>,
    pub ignored_ip_prefixes: Vec<String>,
}

impl Default for SysMonitorSettings {
    fn default() -> Self {
        Self {
            interval_s: 1.0,
            host_label: String::new(),
            preferred_nic_prefixes: DEFAULT_PREFERRED_NIC_PREFIXES
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            ignored_nic_prefixes: DEFAULT_IGNORED_NIC_PREFIXES
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            ignored_ip_prefixes: DEFAULT_IGNORED_IP_PREFIXES
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
        }
    }
}

impl SysMonitorSettings {
    /// 从插件配置 JSON 对象解析并规范化采样设置。
    pub fn from_json(value: &Value) -> Self {
        let mut settings = Self::default();
        let Some(obj) = value.as_object() else {
            return settings;
        };

        if let Some(interval) = obj.get("interval_s").and_then(Value::as_f64) {
            if interval.is_finite() {
                settings.interval_s = interval.clamp(0.5, 10.0);
            }
        }
        if let Some(label) = obj.get("host_label").and_then(Value::as_str) {
            settings.host_label = label.trim().to_string();
        }
        if let Some(arr) = obj.get("preferred_nic_prefixes").and_then(Value::as_array) {
            let parsed: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !parsed.is_empty() {
                settings.preferred_nic_prefixes = parsed;
            }
        }
        if let Some(arr) = obj.get("ignored_nic_prefixes").and_then(Value::as_array) {
            let parsed: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !parsed.is_empty() {
                settings.ignored_nic_prefixes = parsed;
            }
        }
        if let Some(arr) = obj.get("ignored_ip_prefixes").and_then(Value::as_array) {
            let parsed: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if !parsed.is_empty() {
                settings.ignored_ip_prefixes = parsed;
            }
        }
        settings
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryCpu {
    pub percent: f64,
    pub cores: Vec<f64>,
    pub core_count: usize,
    pub load: [f64; 3],
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryMem {
    pub used: u64,
    pub total: u64,
    pub percent: f64,
    pub swap_used: u64,
    pub swap_total: u64,
    pub swap_percent: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TelemetryNicInfo {
    pub speed_rx: u64,
    pub speed_tx: u64,
    pub ip: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TelemetryNet {
    pub primary: String,
    pub interfaces: BTreeMap<String, TelemetryNicInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryDisk {
    pub mount: String,
    pub used: u64,
    pub free: u64,
    pub total: u64,
    pub percent: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TelemetryBattery {
    pub present: bool,
    pub percent: Option<u8>,
    pub plugged: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryTemp {
    pub cpu: Vec<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetryGpu {
    pub name: String,
    pub load: f64,
    pub mem_used_mb: u64,
    pub mem_total_mb: u64,
    pub mem_percent: f64,
    pub temp_c: Option<f64>,
}

/// 面向板端与插件 UI 暴露的完整主机遥测 JSON 快照。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TelemetrySnapshot {
    pub host: String,
    pub platform: String,
    pub timestamp: f64,
    pub uptime_s: u64,
    pub cpu: TelemetryCpu,
    pub mem: TelemetryMem,
    pub net: TelemetryNet,
    pub disk: TelemetryDisk,
    pub battery: TelemetryBattery,
    pub temp: TelemetryTemp,
    pub gpu: Vec<TelemetryGpu>,
}

/// 跨平台磁盘指标计算（macOS APFS 使用 `total - free` 还原真实已用容量）。
pub fn compute_disk_metrics(
    total: u64,
    free: u64,
    reported_used: u64,
    platform_name: &str,
    mount: &str,
) -> TelemetryDisk {
    let actual_used = if platform_name.eq_ignore_ascii_case("darwin") {
        total.saturating_sub(free)
    } else {
        reported_used
    };
    let percent = if total > 0 {
        round_1((actual_used as f64 / total as f64) * 100.0)
    } else {
        0.0
    };
    TelemetryDisk {
        mount: mount.to_string(),
        used: actual_used,
        free,
        total,
        percent,
    }
}

/// 跨平台内存与 Swap 指标计算。
///
/// macOS（darwin）上 `sysinfo` 的 `available_memory()` 以
/// `free + inactive + purgeable - compressor` 估算，压缩内存较大时会塌缩到接近 0，
/// 直接用 `total - available` 会把真实占用（约 70%）误报成 97%~100%；
/// 因此 darwin 固定采用内核口径的 `reported_used`（active + wired + compressed）。
/// 其他平台在 `available` 有效时使用 `total - available`。
pub fn compute_memory_metrics(
    total: u64,
    available: u64,
    reported_used: u64,
    platform_name: &str,
    swap_used: u64,
    swap_total: u64,
) -> TelemetryMem {
    let available_usable = !platform_name.eq_ignore_ascii_case("darwin")
        && total > 0
        && available > 0
        && available <= total;
    let used = if available_usable {
        total - available
    } else if total > 0 {
        reported_used.min(total)
    } else {
        reported_used
    };
    let percent = if total > 0 {
        round_1((used as f64 / total as f64) * 100.0)
    } else {
        0.0
    };
    let swap_percent = if swap_total > 0 {
        round_1((swap_used as f64 / swap_total as f64) * 100.0)
    } else {
        0.0
    };
    TelemetryMem {
        used,
        total,
        percent,
        swap_used,
        swap_total,
        swap_percent,
    }
}

/// 判断给定网卡与 IPv4 是否应被过滤为虚拟/回环接口。
pub fn is_ignored_interface(
    nic_name: &str,
    ipv4: &str,
    ignored_nic_prefixes: &[String],
    ignored_ip_prefixes: &[String],
) -> bool {
    let lower = nic_name.to_ascii_lowercase();
    if ignored_nic_prefixes
        .iter()
        .any(|p| !p.is_empty() && lower.starts_with(&p.to_ascii_lowercase()))
    {
        return true;
    }
    if ipv4.is_empty() {
        return true;
    }
    ignored_ip_prefixes
        .iter()
        .any(|p| !p.is_empty() && ipv4.starts_with(p))
}

/// 选择主物理网卡（优先实时总吞吐最高者，其次按优先前缀顺序稳定排序）。
pub fn select_primary_nic(
    interfaces: &BTreeMap<String, TelemetryNicInfo>,
    preferred_nic_prefixes: &[String],
) -> String {
    interfaces
        .iter()
        .min_by(|(name_a, info_a), (name_b, info_b)| {
            let speed_a = info_a.speed_rx.saturating_add(info_a.speed_tx);
            let speed_b = info_b.speed_rx.saturating_add(info_b.speed_tx);
            speed_b.cmp(&speed_a).then_with(|| {
                nic_priority_key(name_a, preferred_nic_prefixes)
                    .cmp(&nic_priority_key(name_b, preferred_nic_prefixes))
            })
        })
        .map(|(name, _)| name.clone())
        .unwrap_or_default()
}

fn nic_priority_key(name: &str, preferred_prefixes: &[String]) -> (usize, String) {
    let lower = name.to_ascii_lowercase();
    for (idx, prefix) in preferred_prefixes.iter().enumerate() {
        if !prefix.is_empty() && lower.starts_with(&prefix.to_ascii_lowercase()) {
            return (idx, lower);
        }
    }
    (preferred_prefixes.len(), lower)
}

/// 慢速外部探测（温度传感器 / Apple GPU）结果复用时长，
/// 避免每个采样周期都执行高开销的传感器读取与 `ioreg` / `nvidia-smi` 外呼。
const SLOW_PROBE_TTL: Duration = Duration::from_secs(2);

struct SamplerState {
    system: System,
    networks: Networks,
    disks: Disks,
    prev_net_counters: HashMap<String, (u64, u64)>,
    prev_net_instant: Option<Instant>,
    nvidia_smi_available: Option<bool>,
    cpu_warmed: bool,
    temp_cache: Option<(Instant, Vec<f64>)>,
    gpu_cache: Option<(Instant, Vec<TelemetryGpu>)>,
}

impl SamplerState {
    fn new() -> Self {
        let mut system = System::new();
        system.refresh_memory();
        Self {
            system,
            networks: Networks::new_with_refreshed_list(),
            disks: Disks::new_with_refreshed_list(),
            prev_net_counters: HashMap::new(),
            prev_net_instant: None,
            nvidia_smi_available: None,
            cpu_warmed: false,
            temp_cache: None,
            gpu_cache: None,
        }
    }

    /// `sysinfo` 首次刷新 CPU 只建立基线（否则会输出开机以来的累计均值而非实时占用）：
    /// 首次采样前先建立基线并等待最小刷新间隔，确保首帧就是真实瞬时占用。
    fn warm_up_cpu_usage(&mut self) {
        if self.cpu_warmed {
            return;
        }
        self.system.refresh_cpu_usage();
        std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL + Duration::from_millis(10));
        self.cpu_warmed = true;
    }

    fn collect(&mut self, cfg: &SysMonitorSettings) -> TelemetrySnapshot {
        self.warm_up_cpu_usage();
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        self.networks.refresh(true);
        self.disks.refresh(true);

        let cores: Vec<f64> = self
            .system
            .cpus()
            .iter()
            .map(|c| round_1(f64::from(c.cpu_usage()).clamp(0.0, 100.0)))
            .collect();
        let core_count = cores.len();
        let cpu_percent = if core_count > 0 {
            round_1(cores.iter().sum::<f64>() / core_count as f64)
        } else {
            round_1(f64::from(self.system.global_cpu_usage()).clamp(0.0, 100.0))
        };

        let load_avg = System::load_average();
        let cpu = TelemetryCpu {
            percent: cpu_percent,
            cores,
            core_count,
            load: [
                round_2(load_avg.one),
                round_2(load_avg.five),
                round_2(load_avg.fifteen),
            ],
        };

        let platform_name = current_platform_name();
        let mem = compute_memory_metrics(
            self.system.total_memory(),
            self.system.available_memory(),
            self.system.used_memory(),
            platform_name,
            self.system.used_swap(),
            self.system.total_swap(),
        );

        let net = self.collect_network(cfg);
        let disk = self.collect_disk();
        let cpu_temps = self.collect_cpu_temps();
        let gpu = self.probe_gpus();
        let battery = collect_battery();

        TelemetrySnapshot {
            host: resolve_host_label(cfg),
            platform: platform_name.to_string(),
            timestamp: current_unix_timestamp_s(),
            uptime_s: System::uptime(),
            cpu,
            mem,
            net,
            disk,
            battery,
            temp: TelemetryTemp { cpu: cpu_temps },
            gpu,
        }
    }

    fn collect_network(&mut self, cfg: &SysMonitorSettings) -> TelemetryNet {
        let ipv4_map = collect_ipv4_map();
        let now = Instant::now();
        let dt_secs = self
            .prev_net_instant
            .map(|prev| now.duration_since(prev).as_secs_f64())
            .unwrap_or(0.0);

        let mut io_map: HashMap<String, (u64, u64)> = HashMap::new();
        for (name, data) in &self.networks {
            io_map.insert(
                name.clone(),
                (data.total_received(), data.total_transmitted()),
            );
        }

        let mut interfaces = BTreeMap::new();
        let mut next_counters = HashMap::new();

        for (nic, ipv4) in ipv4_map {
            if is_ignored_interface(
                &nic,
                &ipv4,
                &cfg.ignored_nic_prefixes,
                &cfg.ignored_ip_prefixes,
            ) {
                continue;
            }
            let (rx_total, tx_total) = io_map.get(&nic).copied().unwrap_or((0, 0));
            next_counters.insert(nic.clone(), (rx_total, tx_total));

            let (speed_rx, speed_tx) = match self.prev_net_counters.get(&nic) {
                Some(&(prev_rx, prev_tx)) if dt_secs > 0.05 => (
                    ((rx_total.saturating_sub(prev_rx)) as f64 / dt_secs) as u64,
                    ((tx_total.saturating_sub(prev_tx)) as f64 / dt_secs) as u64,
                ),
                _ => (0, 0),
            };

            interfaces.insert(
                nic,
                TelemetryNicInfo {
                    speed_rx,
                    speed_tx,
                    ip: ipv4,
                },
            );
        }

        self.prev_net_counters = next_counters;
        self.prev_net_instant = Some(now);
        let primary = select_primary_nic(&interfaces, &cfg.preferred_nic_prefixes);
        TelemetryNet {
            primary,
            interfaces,
        }
    }

    fn collect_disk(&self) -> TelemetryDisk {
        let platform_name = current_platform_name();
        let preferred_mount = default_disk_mount(platform_name);

        let selected = self
            .disks
            .iter()
            .find(|d| d.mount_point() == Path::new(preferred_mount))
            .or_else(|| {
                self.disks
                    .iter()
                    .find(|d| d.mount_point().to_string_lossy() == "/")
            })
            .or_else(|| self.disks.iter().max_by_key(|d| d.total_space()));

        if let Some(disk) = selected {
            let total = disk.total_space();
            let free = disk.available_space();
            let reported_used = total.saturating_sub(free);
            let mount = disk.mount_point().to_string_lossy().into_owned();
            compute_disk_metrics(total, free, reported_used, platform_name, &mount)
        } else {
            TelemetryDisk {
                mount: preferred_mount.to_string(),
                used: 0,
                free: 0,
                total: 0,
                percent: 0.0,
            }
        }
    }

    fn collect_cpu_temps(&mut self) -> Vec<f64> {
        if let Some((probed_at, cached)) = &self.temp_cache {
            if probed_at.elapsed() < SLOW_PROBE_TTL {
                return cached.clone();
            }
        }
        let temps = self.read_cpu_temps();
        self.temp_cache = Some((Instant::now(), temps.clone()));
        temps
    }

    fn read_cpu_temps(&self) -> Vec<f64> {
        // macOS 的传感器句柄（IOHIDEventSystemClient）非 Send，无法驻留在跨线程采样状态中
        let components = Components::new_with_refreshed_list();
        let mut preferred = Vec::new();
        let mut fallback = Vec::new();

        for comp in &components {
            let Some(temp) = comp.temperature() else {
                continue;
            };
            if !temp.is_finite() || temp <= 0.0 || temp > 150.0 {
                continue;
            }
            let rounded = round_1(f64::from(temp));
            let label = comp.label().to_ascii_lowercase();
            if CPU_TEMP_LABEL_KEYWORDS
                .iter()
                .any(|kw| label.contains(kw))
            {
                preferred.push(rounded);
            } else {
                fallback.push(rounded);
            }
        }

        if !preferred.is_empty() {
            preferred
        } else {
            fallback
        }
    }

    fn probe_gpus(&mut self) -> Vec<TelemetryGpu> {
        if let Some((probed_at, cached)) = &self.gpu_cache {
            if probed_at.elapsed() < SLOW_PROBE_TTL {
                return cached.clone();
            }
        }

        let mut gpus = self.probe_nvidia_gpu();
        if gpus.is_empty() {
            gpus = probe_apple_gpu(self.system.total_memory());
        }
        self.gpu_cache = Some((Instant::now(), gpus.clone()));
        gpus
    }

    fn probe_nvidia_gpu(&mut self) -> Vec<TelemetryGpu> {
        if self.nvidia_smi_available == Some(false) {
            return Vec::new();
        }
        let output = match Command::new("nvidia-smi")
            .args([
                "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu",
                "--format=csv,noheader,nounits",
            ])
            .output()
        {
            Ok(out) => {
                self.nvidia_smi_available = Some(true);
                out
            }
            Err(_) => {
                self.nvidia_smi_available = Some(false);
                return Vec::new();
            }
        };

        if !output.status.success() {
            return Vec::new();
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_nvidia_smi_csv(&stdout)
    }
}

/// 解析 `nvidia-smi --format=csv,noheader,nounits` 输出行。
pub fn parse_nvidia_smi_csv(stdout: &str) -> Vec<TelemetryGpu> {
    let mut gpus = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = trimmed.rsplitn(5, ',').collect();
        if parts.len() < 5 {
            continue;
        }
        let name = parts[4].trim();
        if name.is_empty() {
            continue;
        }
        let load = parts[3]
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
            .map(round_1)
            .unwrap_or(0.0);
        let mem_used_mb = parts[2]
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| v.round() as u64)
            .unwrap_or(0);
        let mem_total_mb = parts[1]
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| v.round() as u64)
            .unwrap_or(0);
        let mem_percent = if mem_total_mb > 0 {
            round_1((mem_used_mb as f64 / mem_total_mb as f64) * 100.0)
        } else {
            0.0
        };
        let temp_c = parts[0]
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
            .map(round_1);

        gpus.push(TelemetryGpu {
            name: name.to_string(),
            load,
            mem_used_mb,
            mem_total_mb,
            mem_percent,
            temp_c,
        });
    }
    gpus
}

/// 采集本机电池电量与充电状态；无电池设备返回 `present: false`。
fn collect_battery() -> TelemetryBattery {
    let absent = TelemetryBattery {
        present: false,
        percent: None,
        plugged: None,
    };
    let Ok(manager) = BatteryManager::new() else {
        return absent;
    };
    let Ok(batteries) = manager.batteries() else {
        return absent;
    };

    let mut count = 0usize;
    let mut percent_sum = 0.0f64;
    let mut plugged = false;
    for battery in batteries.flatten() {
        let soc = f64::from(battery.state_of_charge().get::<ratio_percent>());
        if !soc.is_finite() {
            continue;
        }
        count += 1;
        percent_sum += soc.clamp(0.0, 100.0);
        plugged |= matches!(
            battery.state(),
            BatteryState::Charging | BatteryState::Full | BatteryState::Paused
        );
    }

    if count == 0 {
        return absent;
    }
    TelemetryBattery {
        present: true,
        percent: Some((percent_sum / count as f64).round().clamp(0.0, 100.0) as u8),
        plugged: Some(plugged),
    }
}

#[cfg(target_os = "macos")]
fn probe_apple_gpu(system_total_memory: u64) -> Vec<TelemetryGpu> {
    let Ok(output) = Command::new("/usr/sbin/ioreg")
        .args(["-r", "-d", "1", "-c", "IOAccelerator"])
        .output()
    else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    parse_apple_gpu_ioreg(&String::from_utf8_lossy(&output.stdout), system_total_memory)
}

#[cfg(not(target_os = "macos"))]
fn probe_apple_gpu(_system_total_memory: u64) -> Vec<TelemetryGpu> {
    Vec::new()
}

/// 解析 `ioreg -r -d 1 -c IOAccelerator` 输出中的内置 GPU 利用率与占用内存。
pub fn parse_apple_gpu_ioreg(stdout: &str, system_total_memory: u64) -> Vec<TelemetryGpu> {
    let mut gpus = Vec::new();
    let mut current: Option<(Option<f64>, u64, Option<String>)> = None;

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("+-o") {
            if let Some((load, mem_used_bytes, model)) = current.take() {
                if let Some(gpu) = build_apple_gpu(load, mem_used_bytes, model, system_total_memory) {
                    gpus.push(gpu);
                }
            }
            current = Some((None, 0, None));
            continue;
        }
        let Some((load, mem_used_bytes, model)) = current.as_mut() else {
            continue;
        };
        if let Some(raw) = trimmed.strip_prefix("\"model\"") {
            if let Some(name) = extract_ioreg_string_value(raw) {
                *model = Some(name);
            }
        }
        if let Some(value) = extract_ioreg_number(trimmed, "Device Utilization %") {
            *load = Some(value.clamp(0.0, 100.0));
        }
        if let Some(value) = extract_ioreg_number(trimmed, "In use system memory") {
            *mem_used_bytes = value.max(0.0) as u64;
        }
    }
    if let Some((load, mem_used_bytes, model)) = current.take() {
        if let Some(gpu) = build_apple_gpu(load, mem_used_bytes, model, system_total_memory) {
            gpus.push(gpu);
        }
    }
    gpus
}

fn build_apple_gpu(
    load: Option<f64>,
    mem_used_bytes: u64,
    model: Option<String>,
    system_total_memory: u64,
) -> Option<TelemetryGpu> {
    // 缺少利用率的 IOAccelerator 条目（如仅暴露显示属性）不作为 GPU 数据上报
    let load = load?;
    let mem_used_mb = mem_used_bytes / (1024 * 1024);
    let mem_total_mb = system_total_memory / (1024 * 1024);
    let mem_percent = if mem_total_mb > 0 {
        round_1((mem_used_mb as f64 / mem_total_mb as f64) * 100.0)
    } else {
        0.0
    };
    Some(TelemetryGpu {
        name: model.unwrap_or_else(|| "Apple GPU".to_string()),
        load: round_1(load),
        mem_used_mb,
        mem_total_mb,
        mem_percent,
        temp_c: None,
    })
}

fn extract_ioreg_number(line: &str, key: &str) -> Option<f64> {
    let quoted = format!("\"{key}\"");
    let idx = line.find(&quoted)?;
    let rest = line[idx + quoted.len()..].trim_start();
    let rest = rest.strip_prefix('=')?.trim_start();
    let end = rest
        .find(|c: char| !matches!(c, '0'..='9' | '.' | '-' | '+'))
        .unwrap_or(rest.len());
    if end == 0 {
        return None;
    }
    rest[..end].parse::<f64>().ok().filter(|v| v.is_finite())
}

fn extract_ioreg_string_value(rest: &str) -> Option<String> {
    let rest = rest.trim_start();
    let rest = rest.strip_prefix('=')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    let value = rest[..end].trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

/// 后台周期采集服务：提供无阻塞实时遥测快照读取与配置热更新。
pub struct SysMonitorService {
    settings: Arc<RwLock<SysMonitorSettings>>,
    latest: Arc<RwLock<Option<TelemetrySnapshot>>>,
    sampler: Arc<Mutex<SamplerState>>,
    notify: Arc<Notify>,
    task: Mutex<Option<(CancellationToken, JoinHandle<()>)>>,
}

impl Default for SysMonitorService {
    fn default() -> Self {
        Self::new(SysMonitorSettings::default())
    }
}

impl SysMonitorService {
    /// 创建内置系统遥测服务实例。
    pub fn new(initial: SysMonitorSettings) -> Self {
        Self {
            settings: Arc::new(RwLock::new(initial)),
            latest: Arc::new(RwLock::new(None)),
            sampler: Arc::new(Mutex::new(SamplerState::new())),
            notify: Arc::new(Notify::new()),
            task: Mutex::new(None),
        }
    }

    /// 启动后台定时采样任务（幂等）。
    pub fn start(&self, root_cancel: CancellationToken) {
        let Ok(mut guard) = self.task.lock() else {
            return;
        };
        if let Some((_, handle)) = guard.as_ref() {
            if !handle.is_finished() {
                return;
            }
        }

        let loop_cancel = root_cancel.child_token();
        let cancel_clone = loop_cancel.clone();
        let settings = Arc::clone(&self.settings);
        let latest = Arc::clone(&self.latest);
        let sampler = Arc::clone(&self.sampler);
        let notify = Arc::clone(&self.notify);

        let handle = tokio::spawn(async move {
            loop {
                let cycle_start = Instant::now();
                let cfg = settings
                    .read()
                    .map(|g| g.clone())
                    .unwrap_or_default();

                let sampler_ref = Arc::clone(&sampler);
                let cfg_for_sample = cfg.clone();
                if let Ok(Some(snapshot)) = tokio::task::spawn_blocking(move || {
                    sampler_ref
                        .lock()
                        .map(|mut s| s.collect(&cfg_for_sample))
                        .ok()
                })
                .await
                {
                    if let Ok(mut out) = latest.write() {
                        *out = Some(snapshot);
                    }
                }

                let interval = Duration::from_secs_f64(cfg.interval_s.clamp(0.5, 10.0));
                let wait_dur = interval
                    .saturating_sub(cycle_start.elapsed())
                    .max(Duration::from_millis(50));
                tokio::select! {
                    _ = cancel_clone.cancelled() => break,
                    _ = notify.notified() => continue,
                    _ = tokio::time::sleep(wait_dur) => {}
                }
            }
        });

        *guard = Some((loop_cancel, handle));
    }

    /// 停止后台采样任务。
    pub fn stop(&self) {
        if let Ok(mut guard) = self.task.lock() {
            if let Some((cancel, handle)) = guard.take() {
                cancel.cancel();
                handle.abort();
            }
        }
    }

    /// 热更新采样设置并立即唤醒下一次采集。
    pub fn update_settings(&self, next: SysMonitorSettings) {
        if let Ok(mut guard) = self.settings.write() {
            *guard = next;
        }
        if let Ok(mut latest) = self.latest.write() {
            *latest = None;
        }
        self.notify.notify_one();
    }

    /// 从插件配置 JSON 热更新采样参数。
    pub fn update_settings_json(&self, value: &Value) {
        self.update_settings(SysMonitorSettings::from_json(value));
    }

    /// 读取最新遥测快照；若尚未采样则立即同步采样一次。
    pub fn snapshot(&self) -> TelemetrySnapshot {
        if let Ok(guard) = self.latest.read() {
            if let Some(snap) = guard.as_ref() {
                return snap.clone();
            }
        }
        self.collect_once()
    }

    /// 立即执行一次同步采集并刷新缓存。
    pub fn collect_once(&self) -> TelemetrySnapshot {
        let cfg = self
            .settings
            .read()
            .map(|g| g.clone())
            .unwrap_or_default();
        let snap = self
            .sampler
            .lock()
            .map(|mut s| s.collect(&cfg))
            .unwrap_or_else(|_| empty_fallback_snapshot(&cfg));
        if let Ok(mut latest) = self.latest.write() {
            *latest = Some(snap.clone());
        }
        snap
    }
}

fn empty_fallback_snapshot(cfg: &SysMonitorSettings) -> TelemetrySnapshot {
    TelemetrySnapshot {
        host: resolve_host_label(cfg),
        platform: current_platform_name().to_string(),
        timestamp: current_unix_timestamp_s(),
        uptime_s: System::uptime(),
        cpu: TelemetryCpu {
            percent: 0.0,
            cores: Vec::new(),
            core_count: 0,
            load: [0.0, 0.0, 0.0],
        },
        mem: TelemetryMem {
            used: 0,
            total: 0,
            percent: 0.0,
            swap_used: 0,
            swap_total: 0,
            swap_percent: 0.0,
        },
        net: TelemetryNet {
            primary: String::new(),
            interfaces: BTreeMap::new(),
        },
        disk: TelemetryDisk {
            mount: default_disk_mount(current_platform_name()).to_string(),
            used: 0,
            free: 0,
            total: 0,
            percent: 0.0,
        },
        battery: TelemetryBattery {
            present: false,
            percent: None,
            plugged: None,
        },
        temp: TelemetryTemp { cpu: Vec::new() },
        gpu: Vec::new(),
    }
}

fn collect_ipv4_map() -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(ifaces) = if_addrs::get_if_addrs() else {
        return map;
    };
    for iface in ifaces {
        if let IpAddr::V4(v4) = iface.ip() {
            map.entry(iface.name).or_insert_with(|| v4.to_string());
        }
    }
    map
}

fn resolve_host_label(cfg: &SysMonitorSettings) -> String {
    if !cfg.host_label.is_empty() {
        return cfg.host_label.clone();
    }
    let raw = System::host_name().unwrap_or_else(|| "PineaHost".to_string());
    raw.strip_suffix(".local").unwrap_or(&raw).to_string()
}

fn current_platform_name() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "darwin"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        "linux"
    }
}

fn default_disk_mount(platform_name: &str) -> &'static str {
    if platform_name.eq_ignore_ascii_case("windows") {
        "C:\\"
    } else {
        "/"
    }
}

fn current_unix_timestamp_s() -> f64 {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    (ms / 1000.0 * 1000.0).round() / 1000.0
}

fn round_1(val: f64) -> f64 {
    (val * 10.0).round() / 10.0
}

fn round_2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}
