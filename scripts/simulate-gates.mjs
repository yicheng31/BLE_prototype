// 模擬多個 ESP32 閘門上報 POST /api/readings，不需要實體硬體。
// 用法：npm run simulate -- [選項]，選項見 --help。
import { parseArgs } from "node:util";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

const HELP = `模擬 ESP32 閘門上報

選項：
  --url <網址>         上報網址，預設 http://127.0.0.1:3000/api/readings
  --count <次數>       總共產生幾次過閘事件，預設 20；0 表示不停止
  --interval <毫秒>    事件間隔，預設 1000
  --devices <MAC,...>  要模擬的 BLE MAC，預設為 db:seed 的四件示範物品
  --retry-rate <0~1>   每筆事件以同一識別碼重送的機率，模擬網路重送，預設 0.2
  --no-key             不帶 Idempotency-Key，模擬目前的原韌體
  --seed <整數>        固定亂數種子，讓每次產生的序列相同
  --help               顯示說明`;

const GATES = [
  { gate_id: "GATE_01", location: "圖書館 1 樓大門" },
  { gate_id: "GATE_02", location: "資工系館 1 樓" },
  { gate_id: "GATE_03", location: "學生餐廳入口" }
];
const SEED_MACS = ["02:00:00:00:00:01", "02:00:00:00:00:02", "02:00:00:00:00:03", "02:00:00:00:00:04"];
const MAC = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/;

// mulberry32：小型可重現亂數。
function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function parseOptions(argv) {
  const { values } = parseArgs({ args: argv, options: {
    url: { type: "string", default: "http://127.0.0.1:3000/api/readings" },
    count: { type: "string", default: "20" },
    interval: { type: "string", default: "1000" },
    devices: { type: "string" },
    "retry-rate": { type: "string", default: "0.2" },
    "no-key": { type: "boolean", default: false },
    seed: { type: "string" },
    help: { type: "boolean", default: false }
  } });
  const count = Number(values.count), interval = Number(values.interval), retryRate = Number(values["retry-rate"]);
  if (!Number.isInteger(count) || count < 0) throw new Error("--count 必須是 0 以上的整數");
  if (!Number.isInteger(interval) || interval < 0) throw new Error("--interval 必須是 0 以上的整數");
  if (!(retryRate >= 0 && retryRate <= 1)) throw new Error("--retry-rate 必須介於 0 和 1");
  const devices = (values.devices ? values.devices.split(",") : SEED_MACS).map(mac => mac.trim().toLowerCase());
  for (const mac of devices) if (!MAC.test(mac)) throw new Error(`不是有效的 MAC：${mac}`);
  const seed = values.seed === undefined ? randomBytes(4).readUInt32LE() : Number(values.seed);
  if (!Number.isInteger(seed)) throw new Error("--seed 必須是整數");
  return { url: values.url, count, interval, devices, retryRate, useKey: !values["no-key"], seed, help: values.help };
}

// 每個閘門有自己的開機時間與流水號，模擬實際韌體的 timestamp 與 Idempotency-Key。
export function createSimulation({ devices, seed }) {
  const random = createRandom(seed);
  const pick = list => list[Math.floor(random() * list.length)];
  const startedAt = Date.now();
  const gates = GATES.map(gate => ({ ...gate, bootId: randomBytes(4).toString("hex"),
    bootOffset: Math.floor(random() * 600000), seq: 0 }));
  // 物品從某個閘門出發，之後多半往相鄰閘門移動，產生跨閘門的位置變化。
  const position = new Map(devices.map(mac => [mac, Math.floor(random() * gates.length)]));
  return {
    next() {
      const ble_id = pick(devices);
      const step = random() < 0.6 ? 1 : random() < 0.5 ? 0 : -1;
      const index = (position.get(ble_id) + step + gates.length) % gates.length;
      position.set(ble_id, index);
      const gate = gates[index];
      gate.seq += 1;
      const reading = {
        gate_id: gate.gate_id,
        location: gate.location,
        item_name: `RADAR_${ble_id.slice(-5).replace(":", "")}`.toUpperCase(),
        ble_id,
        rssi: -40 - Math.floor(random() * 26),               // -40 ~ -65，與韌體門檻一致
        timestamp: (gate.bootOffset + Date.now() - startedAt) % 4294967296
      };
      return { reading, key: `${gate.bootId}:${gate.seq}` };
    },
    shouldRetry(rate) { return random() < rate; }
  };
}

async function post(url, reading, key) {
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  if (key) headers["Idempotency-Key"] = key;
  const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(reading), signal: AbortSignal.timeout(8000) });
  const text = await response.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data };
}

function describe(result) {
  if (result.status !== 200) return `HTTP ${result.status} ${typeof result.data === "string" ? result.data : result.data?.message ?? JSON.stringify(result.data)}`;
  const d = result.data;
  const status = d.item_id === null ? "未登記" : d.item_status === "lost" ? "遺失中！" : "一般";
  const merge = d.duplicate ? `，${d.reason === "event_retry" ? "重送已去重" : "連讀合併"}` : "";
  return `200 物品狀態：${status}，次數 ${d.read_count}${merge}`;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function run(options, log = console.log) {
  const sim = createSimulation(options);
  const stats = { sent: 0, ok: 0, failed: 0, retried: 0, deduped: 0, lost: 0 };
  log(`開始模擬：${options.url}，${options.devices.length} 個設備，${GATES.length} 個閘門，` +
    `${options.useKey ? "帶" : "不帶"} Idempotency-Key，seed=${options.seed}`);
  for (let i = 1; options.count === 0 || i <= options.count; i++) {
    const { reading, key } = sim.next();
    const attempts = [false, ...(sim.shouldRetry(options.retryRate) ? [true] : [])];
    for (const isRetry of attempts) {
      stats.sent += 1; if (isRetry) stats.retried += 1;
      try {
        const result = await post(options.url, reading, options.useKey ? key : undefined);
        if (result.status === 200) {
          stats.ok += 1;
          if (result.data.reason === "event_retry") stats.deduped += 1;
          if (!isRetry && result.data.item_status === "lost") stats.lost += 1;
        } else stats.failed += 1;
        log(`${isRetry ? "  └ 重送" : `#${i}`} ${reading.gate_id} ${reading.ble_id} ${reading.rssi} dBm → ${describe(result)}`);
      } catch (error) {
        stats.failed += 1;
        log(`${isRetry ? "  └ 重送" : `#${i}`} ${reading.gate_id} ${reading.ble_id} → 連線失敗：${error.cause?.code ?? error.cause?.errors?.[0]?.code ?? error.message}（後端有啟動嗎？）`);
      }
    }
    if (options.count === 0 || i < options.count) await sleep(options.interval);
  }
  log(`完成：送出 ${stats.sent} 次（含重送 ${stats.retried}），成功 ${stats.ok}，失敗 ${stats.failed}，` +
    `重送被去重 ${stats.deduped}，遺失物過閘 ${stats.lost}`);
  return stats;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseOptions(process.argv.slice(2));
    if (options.help) console.log(HELP);
    else { const stats = await run(options); if (stats.failed > 0) process.exitCode = 1; }
  } catch (error) {
    console.error(error.message); console.error("\n" + HELP); process.exitCode = 2;
  }
}
