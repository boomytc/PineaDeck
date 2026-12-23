import {
  definePineaPlugin,
  type PineaPluginModule,
  type PluginPageContribution,
} from "@pinea-deck/plugin-sdk";

import { mountMonitorPage } from "./monitor_page.js";

export type { TelemetrySnapshot } from "./telemetry.js";

const monitorPage: PluginPageContribution = {
  id: "monitor",
  title: "系统监控",
  icon: "activity",
  order: 10,
  mount(container, ctx) {
    return mountMonitorPage(container, ctx);
  },
};

const plugin: PineaPluginModule = definePineaPlugin({
  id: "sys_monitor",
  name: "系统监控",
  version: "0.2.0",
  pages: [monitorPage],
});

export default plugin;
