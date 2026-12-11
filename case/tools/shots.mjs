// 生成交付截图：案例应用三种视图 + 报告四个章节。
import {mkdir, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {fileURLToPath} from 'node:url';
import {createCampusServer} from '../app/server.mjs';
import {openChrome} from './screenshot.mjs';

const recordsDir = fileURLToPath(new URL('../records/', import.meta.url));
const shotsDir = join(recordsDir, 'screenshots');
await mkdir(shotsDir, {recursive: true});

const app = await createCampusServer({port: 8790});
const reportUrl = value => `${pathToFileURL(join(recordsDir, 'report.html')).href}?section=${value}`;
const chrome = await openChrome();

const shots = [
  {
    file: '01-案例应用-学生活动页.png',
    url: `${app.url}/?role=student&id=2026001&activity=ACT-1003`,
    width: 1440, height: 1000,
    waitFor: "document.querySelectorAll('.activity-card').length >= 3 && document.querySelector('#registration-slot .btn-solid')",
    note: '学生活动页：活动列表、剩余名额、报名按钮',
  },
  {
    file: '02-案例应用-报名成功.png',
    url: `${app.url}/?role=student&id=2026001&activity=ACT-1003`,
    width: 1440, height: 1000,
    waitFor: "document.querySelector('#registration-slot .btn-solid')",
    action: async ({evaluate, waitFor}) => {
      await evaluate("document.querySelector('#registration-slot .btn-solid').click()");
      await waitFor("document.querySelector('#registration-slot .inline-message.is-ok')");
    },
    note: '点击提交报名：名额从 30 降到 29，出现成功提示',
  },
  {
    file: '03-案例应用-组织者名单.png',
    url: `${app.url}/?role=organizer&id=T1001&activity=ACT-1001`,
    width: 1440, height: 1050,
    waitFor: "document.querySelectorAll('.roster tbody tr').length >= 2",
    note: '组织者名单：学号、报名时间、CSV 导出入口',
  },
  {
    file: '04-案例应用-窄屏390.png',
    url: `${app.url}/?role=student&id=2026001&activity=ACT-1002`,
    width: 390, height: 844, scale: 2, mobile: true, fullPage: true,
    waitFor: "document.querySelectorAll('.activity-card').length >= 3",
    note: '390px 窄屏：活动列表与满员状态',
  },
  {
    file: '05-报告-两种模式总览.png',
    url: reportUrl('overview'),
    width: 1440, height: 1100, scale: 1,
    waitFor: "document.querySelector('.section-overview')",
    note: '报告总览：两种模式对照',
  },
  {
    file: '06-报告-分层DEV执行链.png',
    url: `${reportUrl('layered')}&module=D1&revision=1`,
    width: 1440, height: 1400, scale: 1,
    waitFor: "document.querySelectorAll('.module-run:not([hidden])').length === 1",
    note: '分层 DEV：主 DEV 步骤、Worker 任务与复核',
  },
  {
    file: '07-报告-任务交接内容.png',
    url: reportUrl('handoff'),
    width: 1440, height: 1300, scale: 1,
    waitFor: "document.querySelector('.handoff-layout')",
    note: 'D2-T1 实际收到的交接内容与自检证据',
  },
  {
    file: '08-报告-名额接口变更.png',
    url: reportUrl('change'),
    width: 1440, height: 1300, scale: 1,
    waitFor: "document.querySelector('.diff')",
    note: 'CR1：quota.v1 → v2、重交与代码差异',
  },
];

try {
  for (const shot of shots) {
    await chrome.capture({
      ...shot,
      out: join(shotsDir, shot.file),
      settle: 900,
      actionSettle: 1400,
    });
    console.log(`已截图：${shot.file}（${shot.note}）`);
  }
} finally {
  await chrome.close();
  await app.close();
}

await rm(join(recordsDir, 'preview.png'), {force: true});
for (const stale of ['shot-overview.png', 'shot-layered.png', 'shot-handoff.png', 'shot-change.png',
  'crop-diff.png', 'crop-diff2.png', 'crop-diff3.png']) {
  await rm(join(recordsDir, stale), {force: true});
}
