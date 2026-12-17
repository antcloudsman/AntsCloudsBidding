// 从打包后的 app.asar 内部加载 isoScriptRunner，验证临时目录复制 + 子进程执行在真实包中可用。
const asarSvc = 'E:/Project/AntsCloudsBidding/client/release/win-unpacked/resources/app.asar/electron/services/isoScriptRunner.cjs';
const { compileIsoScriptInChild, prepareRuntime } = require(asarSvc);

(async () => {
  console.log('runtime dir:', prepareRuntime());
  const svg = await compileIsoScriptInChild({
    scriptSource: "const part = kit.calloutSvg({ anchor: [10,10], elbow: [30,10], labelPos: [60,10], text: '包内测试', align: 'left', tone: 'blue' }); return '<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"'+width+'\">' + part + '</svg>';",
    width: 640,
    height: 480,
  });
  console.log('ASAR_OK length=', svg.length, 'hasCallout=', svg.includes('iso-callout'));
  process.exit(svg.includes('iso-callout') ? 0 : 2);
})().catch((e) => { console.error('ASAR_FAIL', e.message); process.exit(1); });
