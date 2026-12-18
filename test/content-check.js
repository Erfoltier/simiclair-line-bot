// 返信の中身が今のストア設定と合っているかを確認する（数字の書き換え漏れ防止）
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const sb = { module: { exports: {} }, process: { env: {} }, console,
  require: (n) => n === '@line/bot-sdk' ? { messagingApi: { MessagingApiClient: function () {} }, middleware: () => () => {} }
    : n === 'express' ? Object.assign(() => ({ get() {}, post() {}, use() {}, listen() {} }), { raw: () => () => {} }) : require(n) };
vm.runInNewContext(src + '\n;module.exports={buildReply};', sb);
const { buildReply } = sb.module.exports;

const checks = [
  ['送料はいくらですか', ['1,000円', '15,000円'], ['770']],
  ['発送はいつですか', ['5営業日'], ['7日以内に発送']],
  ['支払い方法は？', ['クレジットカード', 'Apple Pay', 'Google Pay', 'Shop Pay', '銀行振込', '7日以内'], []],
  ['返品できますか', ['7日以内', '不良', 'お受けしておりません', 'ご注文番号', '写真'], ['8日以内', '未開封']],
  ['定期便はありますか', ['お取り扱いはございません'], ['マイページ']],
  ['パスワードを教えて', ['ゼオスキン', '以前ゼオスキンをご購入いただいた方', '「以前購入しました」とお送りください', 'はじめてご購入の方', '初回のみカウンセリングが必要', '購入パスワードはカート画面'], ['カイゲン', 'ワカサプリ', '医師', '診察', 'カウンセリングを受けた方にのみ']],
  ['診察を受けたいです', ['カウンセリング', '購入パスワード'], ['医師', '診察']],
  ['パスワードを教えて', ['カウンセリング前に購入する', '14日以内', 'ご注文番号', '全額返金', '3.6%＋500円', '銀行振込はご利用いただけません', 'カウンセリング予約'], ['5%（最低550円）']],
  ['パスワードを教えて', ['オンラインカウンセリング（LINEのビデオ通話）は無料です', '対面カウンセリングは、ご購入の有無にかかわらず3,300円', '有料カウンセリング（3,300円）', '30日以内'], []],
  ['カウンセリングを予約したい', ['ご案内・料金を見る', 'オンライン・対面をお選びください'], ['医師', '診察', '肌の写真', '事前シート']],
  ['オンラインカウンセリングの予約', ['10分程度', 'https://monshin.ishidahihuka.jp/cs/', '空いている日時を選んで', '3,300円', 'https://simiclair.myshopify.com/pages/counseling'], ['医師', '診察', '肌の写真']],
  ['カウンセリング予約（注文済み）', ['オンラインカウンセリング（LINEのビデオ通話）は無料', 'ご購入の有無にかかわらず3,300円', 'https://monshin.ishidahihuka.jp/cs/', 'https://liff.line.me/2011370154-91Vm3JOa?type=counseling', 'ご注文番号をこのトークに', 'いしだ皮フ科・美容皮膚科', '14日以内', '10分程度', '次の枠をご予約', 'LINEアプリを最新版', '明るい場所', '正面から顔が映る', '通話リクエスト', '直接お電話をおかけすることはできません'], ['医師', '診察']],
  ['カウンセリング予約（未購入）', ['カウンセリング前に購入する', 'オンラインカウンセリング無料', '全額返金', '3.6%＋500円', '銀行振込はご利用いただけません', '有料カウンセリング（3,300円）', '30日以内', '割引コード', 'https://simiclair.myshopify.com/products/online-counseling', '予約ページで空いている日時を選んで', 'https://monshin.ishidahihuka.jp/cs/', 'クリニックでお支払いください（当日施術を受けられた方は無料）', 'https://liff.line.me/2011370154-91Vm3JOa?type=counseling', '10分程度'], ['医師', '診察', '5%（最低550円）']],
  ['支払い方法を教えて', ['クレジットカード', '銀行振込', 'カウンセリング前に購入する場合は、銀行振込はご利用いただけません'], []],
  ['ニキビに効きますか', ['個人差', '医療機関にご相談ください'], ['医師', '診察']],
  ['脱毛チケットと交換したい', ['1,000ポイント', '医療レーザー脱毛の施術料金（税込）から8,000円分', '6か月', '1年に3枚', '医療ニードル（針）脱毛、麻酔代・剃毛代は対象外', 'おつりは出ません', 'お名前（フルネーム）', 'いしだ皮フ科・美容皮膚科と共有', '自由診療', 'https://ishidahihuka.jp/service/datsumou/'], ['医師', '診察', '10,000円']],
  ['ポイントはありますか', ['1ポイント＝1円', '商品代金（税抜・送料抜）', 'ローズクォーツ（会員登録）……1％', '直近12か月のご購入額10万円以上）……2％', '一部だけの利用はできません', '365日', '「そのご注文」は1％', '次のご注文から2％', '毎月1日', '1,000ポイントで、施術料金（税込）から8,000円分', 'https://simiclair.myshopify.com/pages/datsumou-ticket', 'https://simiclair.myshopify.com/pages/points'], ['医師', '診察', '税込の支払額']],
  ['専売品の購入方法', ['ゼオスキン', 'カート画面'], ['カイゲン', 'ワカサプリ', '医師', '診察']],
];
let ng = 0;
for (const [q, must, mustNot] of checks) {
  const r = buildReply(q);
  const miss = must.filter((m) => !r.includes(m));
  const bad = mustNot.filter((m) => r.includes(m));
  if (miss.length || bad.length) { ng++; console.log(`✗ 「${q}」 不足:${miss.join('/')} 誤り:${bad.join('/')}\n   ${r}`); }
  else console.log(`✓ 「${q}」`);
}
process.exitCode = ng ? 1 : 0;
