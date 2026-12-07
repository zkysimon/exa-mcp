import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext, Script } from "node:vm";

const html = readFileSync(new URL("../src/admin.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const helper = script.slice(script.indexOf("function smoothPath("), script.indexOf("function renderChart("));
const smoothPath = runInNewContext(helper + "; smoothPath;");

test("admin script remains valid JavaScript", () => {
  assert.doesNotThrow(() => new Script(script));
});

test("console removes explanatory copy without leaving stale element references", () => {
  for (const removed of ["card-subtitle", "chart-note", "chartNote", "pageDescription", "tokenShield", "console-footer", "gate-art", "gate-pills", "轻盈连接", "各就其位", "点击图例切换曲线"]) {
    assert.ok(!html.includes(removed), `Unexpected explanatory copy: ${removed}`);
  }
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  for (const [, id] of script.matchAll(/\$\("([^"]+)"\)/g)) assert.ok(ids.has(id), `Missing element: ${id}`);
  assert.ok(html.includes('id="keyDeleteAll"'));
  assert.ok(html.includes('id="requestRows"'));
  assert.ok(html.includes('id="keyImport"'));
  assert.ok(html.includes("此操作不可恢复"));
  assert.ok(html.includes("未配置客户端令牌，REST 和 MCP 请求将被拒绝"));
  assert.ok(html.includes("若未设置 CLIENT_TOKEN，REST 和 MCP 请求将全部被拒绝"));
});

test("smooth paths handle empty, single and flat series", () => {
  assert.equal(smoothPath([]), "");
  assert.equal(smoothPath([{ x: 10, y: 5 }]), "M10,5");
  assert.equal(smoothPath([{ x: 0, y: 0 }, { x: 30, y: 0 }]), "M0,0 C10,0 20,0 30,0");
});

test("curves pass through samples, remain smooth and never exceed local peaks or valleys", () => {
  for (const values of [[64,78,110,152,96,174,128], [0,100,0,0,1,0], [4,4,4,4], [0,1,50,51,100], [100,51,50,1,0]]) {
    const points = values.map((y, i) => ({ x: i * 30, y }));
    const path = smoothPath(points);
    assert.ok(path.startsWith(`M0,${values[0]}`));
    const segments = [...path.matchAll(/C([^C]+)/g)].map((m) => m[1].trim().split(/[ ,]+/).map(Number));
    assert.equal(segments.length, values.length - 1);
    for (let i = 0; i < segments.length; i++) {
      const [x1, y1, x2, y2, x3, y3] = segments[i];
      const a = points[i], b = points[i + 1];
      assert.equal(x3,b.x); assert.equal(y3,b.y);
      let previous = a.y;
      for (let step = 1; step <= 100; step++) {
        const t = step / 100, s = 1 - t;
        const y = s ** 3 * a.y + 3 * s ** 2 * t * y1 + 3 * s * t ** 2 * y2 + t ** 3 * y3;
        assert.ok(y >= Math.min(a.y,b.y)-1e-9 && y <= Math.max(a.y,b.y)+1e-9);
        assert.ok(b.y >= a.y ? y >= previous-1e-9 : y <= previous+1e-9);
        previous = y;
      }
      if (i > 0) {
        const [, , prevX, prevY] = segments[i - 1];
        assert.ok(Math.abs((a.y-prevY)/(a.x-prevX) - (y1-a.y)/(x1-a.x)) < 1e-9);
      }
      assert.ok(x1 > a.x && x2 < b.x);
    }
  }
});
