//! PineaDeck 桌面原生可执行入口。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::ExitCode;

fn main() -> ExitCode {
    if let Err(err) = pinea_deck_desktop_lib::run() {
        eprintln!("PineaDeck 桌面端启动失败: {err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
