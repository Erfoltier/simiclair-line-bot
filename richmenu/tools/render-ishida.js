const { chromium } = require('playwright');
const fs = require('fs');
const colors = JSON.parse(fs.readFileSync(__dirname + '/colors.json', 'utf8'));
colors.default.icon = ['#7c3aed', '#ec4899']; colors.blush.icon = ['#7d505a', '#a7767d'];
const ICONS = {
  cal: '<rect x="7" y="9" width="34" height="31" rx="2"/><path d="M7 18h34M15 5v8M33 5v8M14 25h4M22 25h4M30 25h4M14 32h4M22 32h4"/>',
  yen: '<path d="M13 6l11 16 11-16M24 22v20M15 25h18M15 32h18"/>',
  park: '<path d="M24 44s-14-13-14-24a14 14 0 0 1 28 0c0 11-14 24-14 24z"/><path d="M20.5 28V12h5.5a4.5 4.5 0 0 1 0 9h-5.5"/>',
  shop: '<path d="M10 17h28l-2.5 25h-23z"/><path d="M18 21v-7a6 6 0 0 1 12 0v7"/>',
  insta: '<rect x="6" y="6" width="36" height="36" rx="10"/><circle cx="24" cy="24" r="8.5"/><circle cx="34.5" cy="13.5" r="1.4" fill="url(#ig)" stroke="none"/>',
  change: '<path d="M22 40H9a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2h28a2 2 0 0 1 2 2v9"/><path d="M7 18h32M15 5v8M31 5v8"/><path d="M42 33a8 8 0 1 1-2.4-5.7"/><path d="M40.5 22.5v5h-5"/>',
};
// アイコンの高さは段ごとにそろえ（上段250・下段1105）、文字はアイコンの下から始める（上そろえ）
const ITEMS = [
  ['cal', 'ご予約は<br>こちら', 466, 250, 488],
  ['shop', '提携<br>オンライン<br>ショップ', 1280, 250, 552],
  ['yen', '料金表', 2116, 250, 424],
  ['park', 'アクセス<br>駐車場', 400, 1105, 1343],
  ['insta', 'Instagram<br>インスタグラム', 1230, 1105, 1343],
  ['change', 'キャンセル<br>予約変更', 2170, 1105, 1343],
];
const FONTS = '<link href="https://fonts.googleapis.com/css2?family=Shippori+Mincho:wght@500;600&display=swap" rel="stylesheet">';
function html(id, th) {
  const shadow = th.dark ? '0 1px 3px rgba(0,0,0,.45)' : '0 1px 1px rgba(255,255,255,.65)';
  const parts = ITEMS.map(([ic, ja, x, iy, ty]) => `<div class="ic" style="left:${x - 70}px;top:${iy - 70}px"><svg width="140" height="140" viewBox="0 0 48 48" fill="none" stroke="url(#ig)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICONS[ic]}</svg></div>
    <div class="lb" style="left:${x - 500}px;top:${ty}px">${ja}</div>`).join('');
  return `<!doctype html><meta charset="utf-8">${FONTS}<style>*{margin:0}body{width:2500px;height:1686px;position:relative;overflow:hidden;background:url(../blank/stone-blank-${id}.jpg) 0 0/2500px 1686px}
  .ic{position:absolute;width:140px;height:140px;filter:drop-shadow(${shadow})}
  .lb{position:absolute;width:1000px;transform:translateY(-50%);text-align:center;font-family:"Shippori Mincho",serif;font-weight:500;font-size:90px;line-height:1.42;letter-spacing:.17em;text-indent:.17em;color:${th.text};text-shadow:${shadow}}
  </style><body><svg width="0" height="0" style="position:absolute"><defs><linearGradient id="ig" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${th.icon[0]}"/><stop offset="1" stop-color="${th.icon[1]}"/></linearGradient></defs></svg>${parts}</body>`;
}
(async () => {
  const b = await chromium.launch(); const p = await b.newPage({ viewport: { width: 2500, height: 1686 } });
  for (const [id, th] of Object.entries(colors)) {
    fs.writeFileSync(`r_${id}.html`, html(id, th));
    await p.goto(`file://${process.cwd()}/r_${id}.html`); await p.waitForLoadState('load');
    await p.waitForFunction(() => document.fonts.check('90px "Shippori Mincho"', 'インスタグラム'), null, { timeout: 60000 });
    // 背景の石の画像が読み込まれるのを待つ（待たないと白い背景のまま保存されることがある）
    await p.evaluate(async (u) => { const i = new Image(); i.src = u; await i.decode(); }, `../blank/stone-blank-${id}.jpg`);
    await p.waitForTimeout(500);
    await p.screenshot({ path: `../ishida/ishida-${id}.png` });
  }
  await b.close();
})();
