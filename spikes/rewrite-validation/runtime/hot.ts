import assert from "node:assert/strict";

const target = new URL("./hot-target.ts", import.meta.url).pathname;
const source = (v: number) => `
const state=(globalThis as any).hotCheck??={subscribers:[],gen:0};
state.gen++;const generation=state.gen;
state.subscribers.push(()=>console.log('event-v${v}'));
if (generation===1) setTimeout(()=>console.log('inflight-v${v}'),1200);
if (generation===2) state.subscribers.forEach((f:any)=>f());
console.log('ready-v${v}');
`;
await Bun.write(target, source(1));
const child = Bun.spawn(["bun", "--hot", target], { stdout: "pipe", stderr: "pipe" });
let out = "";
const deadline = setTimeout(() => child.kill(), 6500);
try {
  for await (const chunk of child.stdout) {
    out += new TextDecoder().decode(chunk);
    if (out.includes("ready-v1") && !out.includes("edited")) {
      out += "edited\n";
      await Bun.sleep(100);
      await Bun.write(target, source(2));
    }
    if (out.includes("inflight-v1") && out.includes("ready-v2")) break;
  }
  assert(out.includes("event-v1") && out.includes("event-v2") && out.includes("inflight-v1"));
  console.log(out.trim());
} finally {
  clearTimeout(deadline);
  child.kill();
}
