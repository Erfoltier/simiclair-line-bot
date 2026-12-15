// 追加機能（営業時間外の案内・注文トラブルの受付文・スタッフ通知・リッチメニュー・配送状況の確認）の試験
// LINE・Shopifyには接続せず、偽の送信先で動きを確かめる。
// 使い方: node test/feature-check.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadBot(env = {}) {
  const sent = { replies: [], pushes: [] };
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const sandbox = {
    module: { exports: {} },
    process: { env },
    console: { log() {}, warn() {}, error() {} },
    fetch: () => { throw new Error('試験中は外部に接続しない'); },
    URLSearchParams,
    Buffer,
    require: (name) => {
      if (name === '@line/bot-sdk') {
        return {
          messagingApi: {
            MessagingApiClient: function () {
              this.replyMessage = async (m) => sent.replies.push(m);
              this.pushMessage = async (m) => sent.pushes.push(m);
            },
          },
          middleware: () => () => {},
          SignatureValidationFailed: class {},
          JSONParseError: class {},
        };
      }
      if (name === 'express') return Object.assign(() => ({ get() {}, post() {}, use() {}, listen() {} }), { raw: () => () => {} });
      return require(name);
    },
  };
  vm.runInNewContext(src + '\n;module.exports = { respond, buildReply, planReply, isBusinessHours, parseOrderLookup, parseOrderParts, normalizePhone, describeOrder, trackingLines, handleEvent, orderLookupEnabled, counselingReply, buildOrderNotice, verifyShopifyHmac, handleShopifyOrder };', sandbox);
  return { ...sandbox.module.exports, sent };
}

// 日本時間の日時を作る（例：jst('2026-11-10T11:00')）
const jst = (s) => new Date(s + ':00+09:00');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log('✓ ' + name); } else { fail++; console.log('✗ ' + name + (detail ? '\n   ' + detail : '')); }
}

(async () => {
  const bot = loadBot();
  const NOTE = '営業時間外';

  // --- 営業時間 ---
  check('平日11時は営業時間内', bot.isBusinessHours(jst('2026-11-10T11:00')));
  check('平日9時59分は時間外', !bot.isBusinessHours(jst('2026-11-10T09:59')));
  check('平日19時は時間外', !bot.isBusinessHours(jst('2026-11-10T19:00')));
  check('土曜は時間外', !bot.isBusinessHours(jst('2026-11-14T11:00')));
  check('祝日（11/23 勤労感謝の日）は時間外', !bot.isBusinessHours(jst('2026-11-23T11:00')));
  check('年末（12/30）は時間外', !bot.isBusinessHours(jst('2026-12-30T11:00')));
  check('年始（1/4 月曜）は営業日', bot.isBusinessHours(jst('2027-01-04T11:00')));
  check('サーバーがUTCでも日本時間で判定（UTC 0:30 = 日本 9:30 は時間外）', !bot.isBusinessHours(new Date('2026-11-10T00:30:00Z')));

  // --- 営業時間外の一文 ---
  const offHours = jst('2026-11-14T11:00');
  const onHours = jst('2026-11-10T11:00');
  check('時間外：どれにも当てはまらない質問に一文を添える', bot.buildReply('営業時間は？', offHours).includes(NOTE));
  check('時間内：一文は添えない', !bot.buildReply('営業時間は？', onHours).includes(NOTE));
  check('時間外：健康被害の受付文に一文を添える', bot.buildReply('顔が赤くなりました', offHours).includes(NOTE));
  check('時間外：注文トラブルの受付文に一文を添える', bot.buildReply('商品が届かない', offHours).includes(NOTE));
  check('時間外でも、送料などのFAQには添えない', !bot.buildReply('送料はいくらですか', offHours).includes(NOTE));

  // --- 注文トラブルの受付文 ---
  const trouble = bot.buildReply('箱が潰れていました', onHours);
  check('注文トラブル：注文番号・お名前・写真をお願いする', ['ご注文番号', 'お名前', '写真'].every((w) => trouble.includes(w)), trouble);
  check('Shopify未設定なら、配送状況の自動確認は案内しない', !trouble.includes('自動でお調べ'));

  // --- リッチメニュー ---
  const menu = {
    '送料・お届けについて': ['menu_shipping', ['1,000円', '5営業日']],
    'お支払い方法について': ['menu_payment', ['クレジットカード']],
    '送料・お支払いについて': ['menu_shipping_payment', ['1,000円', '5営業日', 'クレジットカード', '銀行振込']],
    '返品・交換について': ['menu_return', ['7日以内', '写真']],
    '専売品の購入方法': ['menu_password', ['カウンセリング']],
    'ご注文状況の確認': ['menu_order_status', ['ご注文番号']],
    'その他のお問い合わせ': ['menu_contact', ['お問い合わせ内容']],
  };
  for (const [label, [type, words]] of Object.entries(menu)) {
    const r = bot.planReply(label);
    check(`メニュー「${label}」→ ${type}`, r.type === type && words.every((w) => r.text.includes(w)), `${r.type}: ${r.text}`);
  }
  check('メニュー文言の前後に空白があっても同じ返信', bot.planReply(' 返品・交換について ').type === 'menu_return');
  check('「その他のお問い合わせ」はスタッフ対応扱い', bot.planReply('その他のお問い合わせ').staff === true);

  // --- 注文番号・連絡先の読み取り ---
  const p = (t) => JSON.stringify(bot.parseOrderLookup(t));
  check('#1001 とメールを読み取る', p('#1001 Taro@Example.com') === JSON.stringify({ orderNumber: '1001', email: 'taro@example.com', phone: null }));
  check('1001 と電話番号を読み取る', p('1001 090-1234-5678') === JSON.stringify({ orderNumber: '1001', email: null, phone: '09012345678' }));
  check('全角の＃１００１と電話番号を読み取る', p('注文番号は＃１００１、電話は０９０１２３４５６７８です') === JSON.stringify({ orderNumber: '1001', email: null, phone: '09012345678' }));
  check('+81 の電話番号を国内の形にそろえる', bot.normalizePhone('+81 90-1234-5678') === '09012345678');
  check('注文番号だけでは確認しない', bot.parseOrderLookup('#1001 はいつ届きますか') === null);
  check('メールアドレスだけでは確認しない', bot.parseOrderLookup('taro@example.com') === null);
  check('電話番号だけでは確認しない（電話番号の一部を注文番号と取り違えない）', bot.parseOrderLookup('09012345678') === null);

  // --- 配送状況の確認（偽のShopify） ---
  const orders = {
    1001: { name: '#1001', email: 'Taro@Example.com', phone: null, cancelledAt: null, displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'FULFILLED',
      shippingAddress: { phone: '+81 90-1234-5678' }, fulfillments: [{ status: 'SUCCESS', trackingInfo: [{ company: 'ヤマト運輸', number: '1234-5678-9012', url: 'https://example.com/track' }] }] },
    1002: { name: '#1002', email: 'hanako@example.com', phone: null, cancelledAt: null, displayFinancialStatus: 'PENDING', displayFulfillmentStatus: 'UNFULFILLED', shippingAddress: null, fulfillments: [] },
    1003: { name: '#1003', email: 'jiro@example.com', phone: null, cancelledAt: '2026-11-01T00:00:00Z', displayFinancialStatus: 'REFUNDED', displayFulfillmentStatus: 'UNFULFILLED', shippingAddress: null, fulfillments: [] },
  };
  const findOrder = async (n) => orders[n] || null;
  let uid = 0;
  const ask = (text, extra = {}) => bot.respond(text, { now: onHours, userId: 'U' + (++uid), findOrder, ...extra });

  let r = await ask('#1001 taro@example.com');
  check('メール一致：発送済みと追跡番号を返す', r.type === 'order_lookup' && r.text.includes('発送済み') && r.text.includes('1234-5678-9012'), r.text);
  r = await ask('1001 09012345678');
  check('配送先の電話番号でも一致とみなす', r.type === 'order_lookup', r.text);
  r = await ask('#1001 someone@example.com');
  check('メール不一致：見つからないと返す（注文の中身は出さない）', r.type === 'order_lookup_not_found' && !r.text.includes('1234-5678-9012'), r.text);
  r = await ask('#9999 taro@example.com');
  check('存在しない注文：不一致と同じ返信', r.type === 'order_lookup_not_found');
  r = await ask('#1002 hanako@example.com');
  check('銀行振込の入金待ち：お振込み確認待ちと返す', r.text.includes('お振込みの確認待ち') && r.text.includes('お振込みの確認後'), r.text);
  r = await ask('#1003 jiro@example.com');
  check('キャンセル済みの注文', r.text.includes('キャンセル済み'), r.text);
  r = await ask('#1001 taro@example.com 届いた箱が潰れていました');
  check('注文トラブル＋注文番号：状況を返し、スタッフ対応にも回す', r.text.includes('発送済み') && r.text.includes('担当スタッフ') && r.staff === true, r.text);
  r = await ask('#1001 taro@example.com 使ったら赤くなりました');
  check('健康被害が含まれていれば、注文確認より健康被害を優先', r.type === 'adverse_event' && r.notify === true, r.type);
  r = await bot.respond('#1001 taro@example.com', { now: onHours, userId: 'Ux', findOrder: async () => { throw new Error('down'); } });
  check('Shopifyに接続できないとき：スタッフ対応に回す', r.type === 'order_lookup_error' && r.staff === true);

  // --- 表記揺れ（どれも #1001 と同じ連絡先として読み取れること） ---
  const same = (t, email, phone) => {
    const r = bot.parseOrderLookup(t);
    return r && r.orderNumber === '1001' && r.email === (email || null) && r.phone === (phone || null);
  };
  const E = 'taro@example.com', P = '09012345678';
  for (const [t, e, ph] of [
    ['＃１００１　ｔａｒｏ＠ｅｘａｍｐｌｅ．ｃｏｍ', E], ['#1001　taro@example.com', E], ['#1001 taro@example.comです', E],
    ['注文番号は1001です。メールはtaro@example.comです', E], ['1001番 taro@example.com', E], ['No.1001 taro@example.com', E],
    ['#1001taro@example.com', E], ['taro@example.com #1001', E], ['#1001\ntaro@example.com', E], ['# 1001 Taro@Example.COM', E],
    ['注文番号：1001 メールアドレス：taro@example.com よろしくお願いします。', E],
    ['注文#1001、電話090-1234-5678', null, P], ['#1001 090ー1234ー5678', null, P], ['#1001 ０９０－１２３４－５６７８', null, P],
    ['#1001 090 1234 5678', null, P], ['#1001 +81 90 1234 5678', null, P], ['#1001 電話は09012345678です', null, P],
    ['#1001 09012345678', null, P], ['#1001　０９０１２３４５６７８', null, P], ['1001 09012345678', null, P],
    ['#1001\n09012345678', null, P], ['#1001、09012345678', null, P], ['#1001 +819012345678', null, P],
    ['#100109012345678', null, P], ['＃１００１０９０１２３４５６７８', null, P],
    ['#1001 0368995322', null, '0368995322'],
  ]) check(`表記揺れ「${t.replace('\n', '↵')}」`, same(t, e, ph), JSON.stringify(bot.parseOrderLookup(t)));

  // --- 2回に分けて送る ---
  let two = await bot.respond('#1001', { now: onHours, userId: 'Utwo', findOrder });
  check('「#1001」だけ：メールアドレスか電話番号をお願いする', two.type === 'order_need_contact' && two.text.includes('#1001') && two.text.includes('メールアドレスまたは電話番号'), two.text);
  two = await bot.respond('taro@example.com', { now: new Date(onHours.getTime() + 60000), userId: 'Utwo', findOrder });
  check('続けてメールアドレスだけ：覚えておいた #1001 で調べる', two.type === 'order_lookup' && two.text.includes('#1001'), two.text);
  two = await bot.respond('taro@example.com', { now: new Date(onHours.getTime() + 120000), userId: 'Utwo', findOrder });
  check('調べ終えたら番号は忘れる（次のメールアドレスだけには番号をお願いする）', two.type === 'order_need_number', two.text);
  await bot.respond('注文番号は1001です', { now: onHours, userId: 'Uphone', findOrder });
  two = await bot.respond('090-1234-5678', { now: new Date(onHours.getTime() + 60000), userId: 'Uphone', findOrder });
  check('「注文番号は1001です」→電話番号だけ：調べる', two.type === 'order_lookup', two.text);
  await bot.respond('#1001', { now: onHours, userId: 'Uphone2', findOrder });
  two = await bot.respond('０９０１２３４５６７８', { now: new Date(onHours.getTime() + 60000), userId: 'Uphone2', findOrder });
  check('「#1001」→全角で続けて書いた電話番号だけ：調べる', two.type === 'order_lookup', two.text);
  await bot.respond('#1001', { now: onHours, userId: 'Uold', findOrder });
  two = await bot.respond('taro@example.com', { now: new Date(onHours.getTime() + 16 * 60000), userId: 'Uold', findOrder });
  check('15分を過ぎたら番号は使わない', two.type === 'order_need_number', two.type);
  await bot.respond('#1001', { now: onHours, userId: 'Uother1', findOrder });
  two = await bot.respond('taro@example.com', { now: onHours, userId: 'Uother2', findOrder });
  check('別の人が送った番号は使わない', two.type === 'order_need_number', two.type);
  two = await bot.respond('#1001 届かないです', { now: onHours, userId: 'Utr', findOrder });
  check('「#1001 届かない」：受付文に連絡先のお願いを添える（スタッフ対応のまま）', two.type === 'order_trouble' && two.staff && two.text.includes('ご注文 #1001 の配送状況をお調べします'), two.text);
  check('金額（15000円）を注文番号と取り違えない', (await bot.respond('15000円以上で送料無料ですか', { now: onHours, userId: 'Uyen', findOrder })).type === 'faq_shipping');
  // 再送で届く順番が入れ替わった場合：送った時刻（sentAt）で前後を判断する
  const t0 = onHours.getTime();
  two = await bot.respond('taro@example.com', { now: onHours, userId: 'Uorder', findOrder, sentAt: t0 + 60000 });
  await bot.respond('#1001', { now: onHours, userId: 'Uorder', findOrder, sentAt: t0 + 120000 });
  check('注文番号より前に送られた連絡先（あとから届いた）とは組み合わせない', two.type === 'order_need_number', two.type);
  await bot.respond('#1001', { now: onHours, userId: 'Uorder2', findOrder, sentAt: t0 + 120000 });
  two = await bot.respond('taro@example.com', { now: onHours, userId: 'Uorder2', findOrder, sentAt: t0 + 60000 });
  check('番号より前の時刻の連絡先には使わない（番号は覚えたまま）', two.type === 'order_need_number', two.type);
  two = await bot.respond('taro@example.com', { now: onHours, userId: 'Uorder2', findOrder, sentAt: t0 + 180000 });
  check('そのあと番号より後に送られた連絡先なら調べる', two.type === 'order_lookup', two.type);
  check('数字だけ「1001」も注文番号とみなす', (await bot.respond('1001', { now: onHours, userId: 'Unum', findOrder })).type === 'order_need_contact');

  // --- 追跡ページ ---
  const tl = (company, number, url) => bot.trackingLines({ company, number, url }).join('\n');
  let x = tl('Yamato (JA)', '1234-5678-9012');
  check('Yamato (JA)：「ヤマト運輸」と表示し、追跡ページを組み立てる', x.includes('配送会社：ヤマト運輸') && x.includes('crjz.b.NQ0010?id=123456789012'), x);
  x = tl('Sagawa (JA)', '123456789012');
  check('Sagawa (JA)：「佐川急便」と追跡ページ', x.includes('配送会社：佐川急便') && x.includes('okurijoNo=123456789012'), x);
  x = tl('Japan Post (JA)', 'AB123456789JP');
  check('Japan Post (JA)：「日本郵便」と追跡ページ（英字入りの番号もそのまま）', x.includes('配送会社：日本郵便') && x.includes('reqCodeNo1=AB123456789JP'), x);
  x = tl('ゆうパケット', '１２３４５６７８９０１２');
  check('ゆうパケット・全角の番号：日本郵便として半角の番号で組み立てる', x.includes('日本郵便') && x.includes('reqCodeNo1=123456789012'), x);
  x = tl('Yamato (JA)', '123456789012', 'https://example.com/track/1');
  check('Shopify側に追跡URLがあれば、そちらを優先する', x.includes('https://example.com/track/1') && !x.includes('kuronekoyamato'), x);
  x = tl('西濃運輸', '123456789012');
  check('知らない配送会社：社名はそのまま、URLは付けない', x.includes('配送会社：西濃運輸') && !x.includes('配送状況'), x);
  x = tl('', '123456789012');
  check('配送会社が空：「－」と表示し、URLは付けない', x.includes('配送会社：－') && !x.includes('配送状況'), x);

  // 同じ人からの確認は10分に5回まで
  const many = [];
  for (let i = 0; i < 6; i++) many.push(await bot.respond('#9999 a@example.com', { now: onHours, userId: 'Ulimit', findOrder }));
  check('同じ人の6回目の確認は止める', many[4].type === 'order_lookup_not_found' && many[5].type === 'order_lookup_limited');
  const later = await bot.respond('#9999 a@example.com', { now: new Date(onHours.getTime() + 11 * 60 * 1000), userId: 'Ulimit', findOrder });
  check('10分たてば再び確認できる', later.type === 'order_lookup_not_found');

  // --- LINEとのやり取り（偽のLINE） ---
  const notifyBot = loadBot({ STAFF_NOTIFY_TO: 'Cstaffgroup' });
  const ev = (text, source = { type: 'user', userId: 'Ucustomer' }) => ({ type: 'message', replyToken: 'rt', source, message: { type: 'text', text } });

  await notifyBot.handleEvent(ev('顔が赤くなりました'));
  check('健康被害：お客様に受付文を返す', notifyBot.sent.replies.length === 1 && notifyBot.sent.replies[0].messages[0].text.includes('担当スタッフ'));
  const push = notifyBot.sent.pushes[0];
  check('健康被害：スタッフのグループに通知する', push && push.to === 'Cstaffgroup' && push.messages[0].text.includes('健康被害'));
  check('通知にはお客様のメッセージ本文を載せない', push && !push.messages[0].text.includes('赤くなりました'));

  await notifyBot.handleEvent(ev('送料はいくらですか'));
  check('健康被害以外では通知しない', notifyBot.sent.pushes.length === 1);

  const before = notifyBot.sent.replies.length;
  await notifyBot.handleEvent(ev('今日のシフトどうする？', { type: 'group', groupId: 'Cstaffgroup', userId: 'Ustaff' }));
  check('スタッフのグループ内の会話には返信しない', notifyBot.sent.replies.length === before);

  await notifyBot.handleEvent({ type: 'join', replyToken: 'rt2', source: { type: 'group', groupId: 'Cnewgroup' } });
  const joinReply = notifyBot.sent.replies[notifyBot.sent.replies.length - 1].messages[0].text;
  check('グループに招待されたら、通知先に設定するIDを知らせる', joinReply.includes('Cnewgroup') && joinReply.includes('STAFF_NOTIFY_TO'));

  // --- カウンセリング予約 ---
  const tmplOf = (r) => (r.messages || []).filter((m) => m.type === 'template').pop();
  const limitsOk = (t) => t && t.altText.length <= 400 && t.template.title.length <= 40 && t.template.text.length <= 60 &&
    t.template.actions.length >= 1 && t.template.actions.length <= 4 && t.template.actions.every((a) => a.label.length <= 20);
  let cr = bot.planReply('カウンセリングを予約したい');
  let tp = tmplOf(cr);
  const GUIDE = 'https://simiclair.myshopify.com/pages/counseling';
  check('予約の案内：ボタンは「ご案内・料金を見る」「オンラインの予約」「対面の予約」の3つ', cr.type === 'counseling' && tp && tp.template.actions.length === 3 &&
    tp.template.actions[0].label === 'ご案内・料金を見る' && tp.template.actions[0].uri === GUIDE &&
    tp.template.actions[1].label === 'オンラインの予約' && tp.template.actions[1].uri === 'https://monshin.ishidahihuka.jp/cs/' &&
    tp.template.actions[2].label === '対面の予約' && tp.template.actions[2].uri === 'https://liff.line.me/2011370154-91Vm3JOa?type=counseling', JSON.stringify(tp));
  check('予約の案内：「事前シートを入力（必須）」のボタンは出さない', !JSON.stringify(cr.messages).includes('事前シート') && !JSON.stringify(tp.template.actions).includes('counseling-sheet'));
  check('最初の説明文は短い（120字以内）', cr.text.length <= 120, String(cr.text.length));
  const onl = await bot.respond('オンラインカウンセリングの予約', { now: onHours, userId: 'Uonl', findOrder });
  check('「オンラインカウンセリングの予約」と送られたら予約ページを案内', onl.type === 'counseling_online' && onl.text.includes('https://monshin.ishidahihuka.jp/cs/') && onl.text.includes(GUIDE), onl.text);
  const onlReq = await bot.respond('#1002 11/20 14:00でお願いします', { now: onHours, userId: 'Uonl', findOrder });
  check('オンライン予約のあとに届いた日時は予約の受付', onlReq.type === 'counseling_request', onlReq.type);
  check('ボタンの文字数などがLINEの上限内', limitsOk(tp), JSON.stringify(tp));
  check('メニュー「カウンセリング予約」も同じボタン', bot.planReply('カウンセリング予約').type === 'menu_counseling' && tmplOf(bot.planReply('カウンセリング予約')));
  check('「オンラインカウンセリング」と送られても同じ案内', bot.planReply('オンラインカウンセリング').type === 'counseling');
  const ord = await bot.respond('カウンセリング予約（注文済み）', { now: offHours, userId: 'Uord', findOrder });
  check('注文済み：無料の案内＋スタッフ対応＋時間外の一文', ord.type === 'counseling_ordered' && ord.staff && ord.text.includes('無料') && ord.text.includes(NOTE), ord.text);
  check('全角・半角のかっこの違いでも注文済みと分かる', bot.planReply('カウンセリング予約(注文済み)').type === 'counseling_ordered');
  const req1 = await bot.respond('#1001 オンライン 12/1 10時、12/2 14時、12/3 11時', { now: onHours, userId: 'Uord', findOrder });
  check('注文済みを選んだあと：注文番号と日時は配送状況の確認ではなく予約の受付（スタッフ対応）', req1.type === 'counseling_request' && req1.staff, req1.type);
  const after = await bot.respond('#1001', { now: onHours, userId: 'Uord', findOrder });
  check('受付のあとは元どおり：注文番号だけなら連絡先を聞く', after.type === 'order_need_contact', after.type);
  const newR = await bot.respond('カウンセリング予約（未購入）', { now: offHours, userId: 'Unew', findOrder });
  check('未購入：2つの方法の案内（スタッフ対応にはしない）', newR.type === 'counseling_new' && !newR.staff && newR.text.includes('【1】') && newR.text.includes('【2】'), newR.text);
  check('未購入：対面は初期値の予約申請フォーム（いしだ皮フ科のLINE）を案内', newR.text.includes('https://liff.line.me/2011370154-91Vm3JOa?type=counseling') && !newR.text.includes('「対面希望」'), newR.text);
  const req2 = await bot.respond('対面希望です。12月3日 15時か12月5日 11時でお願いします', { now: onHours, userId: 'Unew', findOrder });
  check('未購入を選んだあと：対面希望と日時は予約の受付', req2.type === 'counseling_request', req2.type);
  const req3 = await bot.respond('#1050 カウンセリング希望 12/1 10時 12/2 10時 12/3 10時', { now: onHours, userId: 'Ulater', findOrder });
  check('2択を選んでいなくても、注文番号＋予約の言葉＋日時なら予約の受付', req3.type === 'counseling_request', req3.type);
  const look = await bot.respond('#1001 taro@example.com', { now: onHours, userId: 'Uord2', findOrder });
  check('メールアドレスつきの注文番号は、ふつうに配送状況を確認する', look.type !== 'counseling_request', look.type);
  const ordB = await bot.respond('カウンセリング予約（注文済み）', { now: onHours, userId: 'Uord3', findOrder });
  const look2 = await bot.respond('#1001 taro@example.com', { now: onHours, userId: 'Uord3', findOrder });
  check('注文済みを選んだあとでも、メールアドレスつきなら配送状況の確認', ordB.type === 'counseling_ordered' && look2.type !== 'counseling_request', look2.type);
  const late = await bot.respond('12/1に注文した商品はいつ届きますか', { now: onHours, userId: 'Unone', findOrder });
  check('予約と関係ない日付入りの質問は予約の受付にしない', late.type !== 'counseling_request', late.type);
  check('予約のキャンセルは注文トラブル（スタッフ対応）に回す', bot.planReply('カウンセリングの予約をキャンセルしたい').type === 'order_trouble');
  check('事前カウンセリングシート：オンラインの予約ページの中で入力するので、LINEではシートのページを案内しない',
    ![cr, ord, newR, req1, onl].some((r) => JSON.stringify(r).includes('counseling-sheet')));
  check('オンライン予約の返信で「シートは予約ページの中で入力」と伝える', onl.text.includes('事前カウンセリングシートも予約ページの中で'), onl.text);
  const firstMsgs = bot.planReply('カウンセリング予約').messages;
  check('最初の返信：短い説明文 → ボタンのカード の2通', firstMsgs.length === 2 && firstMsgs[0].type === 'text' && firstMsgs[1].template.type === 'buttons', JSON.stringify(firstMsgs.map((m) => m.type)));
  check('注文済み・未購入・オンライン予約の返信は文章1通（シートのカードは付けない）', [ord, newR, onl].every((r) => r.messages && r.messages.length === 1 && r.messages[0].type === 'text'));
  check('カードがLINEの上限（タイトル40字・本文60字・ボタン20字）以内', [firstMsgs[1]].every((m) => m.template.title.length <= 40 && m.template.text.length <= 60 && m.template.actions.every((a) => a.label.length <= 20)));
  check('ビデオ通話で肌を見るので、肌の写真は求めない', ![cr.text, ord.text, newR.text, req1.text, onl.text].some((t) => t.includes('肌の写真')));
  check('カウンセリングの返信に「医師」「診察」を使わない', !/医師|診察/.test(JSON.stringify(cr) + ord.text + newR.text + req1.text));

  const urlBot = loadBot({ COUNSELING_FACE_URL: 'https://example.com/face' });
  const newU = urlBot.planReply('カウンセリング予約（未購入）');
  check('対面フォーム設定済み：未購入の案内にフォームのURL、「対面希望」の案内は出さない', newU.text.includes('https://example.com/face') && !newU.text.includes('「対面希望」'), newU.text);
  const badBot = loadBot({ COUNSELING_FACE_URL: 'http://insecure.example.com' });
  check('https 以外のURLは使わない（初期値のフォームを案内）', badBot.planReply('カウンセリング予約（未購入）').text.includes('https://liff.line.me/2011370154-91Vm3JOa?type=counseling'));
  const offBot = loadBot({ COUNSELING_FACE_URL: 'none' });
  check('COUNSELING_FACE_URL=none ならフォームを出さず「対面希望」をこのトークで受け付ける', offBot.planReply('カウンセリング予約（未購入）').text.includes('「対面希望」'));

  const lineBot = loadBot();
  await lineBot.handleEvent({ type: 'message', replyToken: 'rt', source: { type: 'user', userId: 'Ux' }, message: { type: 'text', text: 'カウンセリング予約' }, webhookEventId: 'ev-c1', timestamp: Date.now() });
  const sentMsgs = lineBot.sent.replies[0] && lineBot.sent.replies[0].messages;
  check('LINEには短い説明文とボタンのカードの2通をまとめて返す', sentMsgs && sentMsgs.length === 2 && sentMsgs[0].type === 'text' && sentMsgs[1].type === 'template', JSON.stringify(sentMsgs));

  // --- 失礼にならないための「返信しない」ルール ---
  const qb = loadBot();
  const q0 = new Date('2026-11-30T11:00:00+09:00').getTime();   // 月曜 営業時間内
  const at = (min) => ({ now: new Date(q0 + min * 60000), sentAt: q0 + min * 60000, findOrder });
  for (const t of ['ありがとうございました', '連絡ありがとうございました', '了解しました！', 'よろしくお願いします🙇‍♀️', 'わかりました。ありがとうございます', 'はい', 'OKです', '承知しました。', 'ご丁寧に本当にありがとうございます', 'ご対応ありがとうございました！']) {
    const r = await qb.respond(t, { ...at(0), userId: 'Uthanks' });
    check(`お礼・あいづちだけには返信しない：「${t}」`, r.silent === true, r.type);
  }
  for (const t of ['ありがとうございます。送料はいくらですか', 'ありがとうございます、肌が赤くなりました', 'わかりました。注文をキャンセルしたいです']) {
    const r = await qb.respond(t, { ...at(0), userId: 'Uthanks2-' + t });
    check(`お礼に質問や内容が付いていれば返信する：「${t}」`, !r.silent, r.type);
  }
  const c1 = await qb.respond('商品について相談があります', { ...at(0), userId: 'Uconv' });
  check('会話のはじめ：受付の返信は1回出す', c1.type === 'fallback' && !c1.silent, c1.type);
  const c2 = await qb.respond('先週買った美容液のことなんですが', { ...at(5), userId: 'Uconv' });
  check('会話の途中：同じ受付の返信は繰り返さない', c2.silent === true, c2.type);
  const c3 = await qb.respond('注文した商品が届いていません', { ...at(10), userId: 'Uconv' });
  check('会話の途中：注文トラブルの受付文も繰り返さない', c3.silent === true && c3.suppressedType === 'order_trouble', c3.type);
  const c4 = await qb.respond('送料はいくらですか', { ...at(15), userId: 'Uconv' });
  check('会話の途中：よくある質問の言葉が入っていても自動返信しない', c4.silent === true && c4.suppressedType === 'faq_shipping', c4.type);
  const c4b = await qb.respond('#1001 taro@example.com', { ...at(16), userId: 'Uconv' });
  check('会話の途中：注文番号とメールアドレスが送られても自動では調べて返さない（スタッフが対応）', c4b.silent === true, c4b.type);
  const tk1 = await qb.respond('脱毛チケットと交換したいです', { ...at(0), userId: 'Uticket' });
  check('脱毛チケット：案内を返し、スタッフ対応の会話にする', tk1.type === 'hair_removal_ticket' && !tk1.silent && tk1.text.includes('8,000円分'), tk1.type);
  const tk2 = await qb.respond('山田花子です', { ...at(3), userId: 'Uticket' });
  check('脱毛チケット：続けて送られたお名前には自動返信しない（スタッフが受信箱で対応）', tk2.silent === true, tk2.type);
  const c5 = await qb.respond('その他のお問い合わせ', { ...at(20), userId: 'Uconv' });
  check('会話の途中でも、メニューのボタンを押したときは答える', c5.type === 'menu_contact' && !c5.silent, c5.type);
  const c6 = await qb.respond('顔が赤くなりました', { ...at(25), userId: 'Uconv' });
  check('会話の途中の健康被害：返信は控えるが、通知の印は残す', c6.silent === true && c6.notify === true, JSON.stringify(c6).slice(0, 80));
  const c7 = await qb.respond('まだ相談したいことがあります', { ...at(25 + 23 * 60), userId: 'Uconv' });
  check('最後のメッセージから24時間以内は、まだ会話の途中', c7.silent === true, c7.type);
  const c8 = await qb.respond('別件で相談があります', { ...at(25 + 23 * 60 + 25 * 60), userId: 'Uconv' });
  check('24時間以上あいたら、受付の返信をまた出す', c8.type === 'fallback' && !c8.silent, c8.type);
  const other = await qb.respond('商品について相談があります', { ...at(5), userId: 'Uother' });
  check('別のお客様には影響しない', other.type === 'fallback' && !other.silent, other.type);
  const shortBot = loadBot({ STAFF_QUIET_HOURS: '2' });
  await shortBot.respond('相談があります', { ...at(0), userId: 'Us' });
  const s2 = await shortBot.respond('追加の相談です', { ...at(3 * 60), userId: 'Us' });
  check('STAFF_QUIET_HOURS で会話の途中とみなす時間を変えられる', s2.type === 'fallback' && !s2.silent, s2.type);

  const hb = loadBot({ STAFF_NOTIFY_TO: 'Cstaff' });
  await hb.handleEvent({ ...ev('相談があります', { type: 'user', userId: 'Uh' }), webhookEventId: 'q1', timestamp: q0 });
  await hb.handleEvent({ ...ev('ありがとうございました', { type: 'user', userId: 'Uh' }), webhookEventId: 'q2', timestamp: q0 + 60000 });
  await hb.handleEvent({ ...ev('もう少し詳しく聞きたいです', { type: 'user', userId: 'Uh' }), webhookEventId: 'q3', timestamp: q0 + 120000 });
  await hb.handleEvent({ ...ev('顔がかゆくなりました', { type: 'user', userId: 'Uh' }), webhookEventId: 'q4', timestamp: q0 + 180000 });
  check('LINEに送る返信は最初の受付の1回だけ（お礼・会話の途中は送らない）', hb.sent.replies.length === 1, `replies=${hb.sent.replies.length}`);
  check('会話の途中の健康被害でも、スタッフへの通知は送る', hb.sent.pushes.length === 1, `pushes=${hb.sent.pushes.length}`);

  // --- 購入歴のある方への購入パスワードの案内（パスワードは試験用のダミー） ---
  const pwBot = loadBot({ ZO_PURCHASE_PASSWORD: 'test-pass-123' });
  const pw0 = new Date('2026-12-14T11:00:00+09:00').getTime();
  const pat = (min, u) => ({ now: new Date(pw0 + min * 60000), sentAt: pw0 + min * 60000, userId: u, findOrder });
  const r1 = await pwBot.respond('以前ゼオスキンを購入しました。パスワードを教えてください', pat(0, 'Upw1'));
  check('購入歴あり＋パスワード：パスワードをそのまま伝える（スタッフ対応にしない）', r1.type === 'faq_password_repeat' && r1.text.includes('「test-pass-123」') && !r1.staff, r1.text);
  check('購入歴ありへの返信は「いつもご利用いただき…」で始まり、カウンセリングが必要とは言わない', r1.text.startsWith('いつもご利用いただきありがとうございます') && !r1.text.includes('カウンセリング'), r1.text);
  const r2a = await pwBot.respond('パスワードを教えて', pat(0, 'Upw2'));
  check('はじめての方への案内にはパスワードを書かない', r2a.type === 'faq_password' && !r2a.text.includes('test-pass-123'), r2a.text);
  check('はじめての方への案内に「以前購入しました」と送れば伝えると書く', r2a.text.includes('「以前購入しました」とお送りください'));
  const r2b = await pwBot.respond('以前購入しました', pat(3, 'Upw2'));
  check('パスワードの案内のあと「以前購入しました」と来たら伝える', r2b.type === 'faq_password_repeat' && r2b.text.includes('test-pass-123'), r2b.type);
  const r3 = await pwBot.respond('以前購入しました', pat(0, 'Upw3'));
  check('パスワードの話をしていない人の「以前購入しました」だけでは伝えない', r3.type !== 'faq_password_repeat', r3.type);
  await pwBot.respond('パスワードを教えて', pat(0, 'Upw4'));
  const r4 = await pwBot.respond('以前購入しました', pat(45, 'Upw4'));
  check('パスワードの案内から30分すぎたら、二段目では伝えない', r4.type !== 'faq_password_repeat', r4.type);
  const r5 = await pwBot.respond('前回買った商品が届きません', pat(0, 'Upw5'));
  check('購入歴の言葉があっても、注文トラブルはパスワードを伝えない', r5.type === 'order_trouble' && !r5.text.includes('test-pass-123'), r5.type);
  const r6 = await pwBot.respond('前回のゼオスキンで肌が赤くなりました', pat(0, 'Upw6'));
  check('購入歴の言葉があっても、健康被害はパスワードを伝えない', r6.type === 'adverse_event' && !r6.text.includes('test-pass-123'), r6.type);
  const noPw = loadBot();
  const r7 = await noPw.respond('リピートです。購入パスワードを教えてください', pat(0, 'Upw7'));
  check('ZO_PURCHASE_PASSWORD 未設定なら、スタッフがお知らせする受付（パスワードは出さない）', r7.type === 'faq_password_repeat' && r7.staff === true && r7.text.includes('担当スタッフより'), r7.text);

  // --- Webhookの再送：同じイベントが2回届いても1回だけ処理する ---
  const dupBot = loadBot({ STAFF_NOTIFY_TO: 'Cstaff' });
  const dupEv = { ...ev('顔が赤くなりました'), webhookEventId: '01HXYZDUP', timestamp: Date.now() };
  await dupBot.handleEvent(dupEv);
  await dupBot.handleEvent({ ...dupEv, deliveryContext: { isRedelivery: true } });
  check('同じイベントIDが2回届いても、返信も通知も1回だけ', dupBot.sent.replies.length === 1 && dupBot.sent.pushes.length === 1,
    `replies=${dupBot.sent.replies.length} pushes=${dupBot.sent.pushes.length}`);
  await dupBot.handleEvent({ ...ev('送料はいくらですか', { type: 'user', userId: 'Uanother' }), webhookEventId: '01HXYZOTHER', timestamp: Date.now() });
  check('別のイベントIDなら、ふつうに返信する', dupBot.sent.replies.length === 2);

  const silentBot = loadBot();
  await silentBot.handleEvent(ev('顔が赤くなりました'));
  check('STAFF_NOTIFY_TO が未設定なら通知しない（返信はする）', silentBot.sent.pushes.length === 0 && silentBot.sent.replies.length === 1);

  // Shopifyの設定があるときは、案内文に自動確認の説明が入る
  const shopBot = loadBot({ SHOPIFY_SHOP: 'example', SHOPIFY_CLIENT_ID: 'id', SHOPIFY_CLIENT_SECRET: 'secret' });
  check('Shopify設定あり：注文トラブルの受付文に自動確認の案内', shopBot.buildReply('商品が届かない', onHours).includes('自動でお調べ'));
  check('Shopify設定あり：メニュー「ご注文状況の確認」は自動確認の案内', shopBot.planReply('ご注文状況の確認').text.includes('#1001'));

  // --- 注文の通知（Shopifyで注文が入ったら、オーナーの個人LINEへ） ---
  const crypto = require('crypto');
  const WH_SECRET = 'test-webhook-key';
  const sign = (body, key = WH_SECRET) => crypto.createHmac('sha256', key).update(body).digest('base64');
  const sampleOrder = {
    id: 6123456789012, name: '#1042', order_number: 1042, created_at: '2026-11-29T14:05:00+09:00',
    total_price: '23100.00', current_total_price: '23100.00', financial_status: 'paid', test: false,
    customer: { first_name: '花子', last_name: '山田', email: 'hanako@example.com', phone: '09012345678' },
    shipping_address: { name: '山田 花子', address1: '東京都豊島区東池袋1-2-3', phone: '09012345678', province: '東京都' },
    email: 'hanako@example.com', phone: '09012345678',
    line_items: [
      { title: '【ZO SKIN HEALTH】スキンブライセラム', variant_title: null, quantity: 1 },
      { title: '高濃度ビタミンC', variant_title: '5個セット', quantity: 2 },
    ],
  };
  const nb = loadBot({ ORDER_NOTIFY_TO: 'Uowner', SHOPIFY_WEBHOOK_SECRET: WH_SECRET });
  const notice = nb.buildOrderNotice(sampleOrder);
  check('注文通知：注文番号・合計・支払い・商品・個数が入る',
    notice.includes('#1042') && notice.includes('¥23,100') && notice.includes('支払い済み') &&
    notice.includes('スキンブライセラム ×1') && notice.includes('高濃度ビタミンC（5個セット） ×2'), notice);
  check('注文通知：日時は日本時間', notice.includes('日時：11/29 14:05'), notice);
  check('注文通知：管理画面の注文ページへのリンクが入る', notice.includes('https://admin.shopify.com/store/ehhk60-bq/orders/6123456789012'), notice);
  check('注文通知：お客様の氏名・住所・メール・電話番号は載せない',
    !/花子|山田|東池袋|hanako|09012345678/.test(notice), notice);
  check('注文通知：テスト注文はそうとわかる', nb.buildOrderNotice({ ...sampleOrder, test: true }).includes('テスト注文'));
  const manyItems = { ...sampleOrder, line_items: Array.from({ length: 13 }, (_, i) => ({ title: '商品' + (i + 1), quantity: 1 })) };
  const manyNotice = nb.buildOrderNotice(manyItems);
  check('注文通知：商品が多いときは10点まで＋「ほか○点」', manyNotice.includes('商品10 ×1') && !manyNotice.includes('商品11') && manyNotice.includes('ほか3点'), manyNotice);

  const body = Buffer.from(JSON.stringify(sampleOrder), 'utf8');
  const hdr = (extra = {}) => ({ 'x-shopify-hmac-sha256': sign(body), 'x-shopify-topic': 'orders/create', 'x-shopify-webhook-id': 'wh-1', ...extra });
  check('署名の確認：正しい署名は通る', nb.verifyShopifyHmac(body, sign(body), WH_SECRET));
  check('署名の確認：別のキーの署名は通らない', !nb.verifyShopifyHmac(body, sign(body, 'updBody-key'), WH_SECRET));
  check('署名の確認：本文を書き換えると通らない', !nb.verifyShopifyHmac(Buffer.from(body.toString().replace('23100', '1')), sign(body), WH_SECRET));

  r = await nb.handleShopifyOrder(body, hdr(), new Date());
  check('正しい注文の通知が届くと、通知先へLINEを1通送る', r.status === 200 && nb.sent.pushes.length === 1 && nb.sent.pushes[0].to === 'Uowner', JSON.stringify(r));
  r = await nb.handleShopifyOrder(body, hdr({ 'x-shopify-webhook-id': 'wh-2' }), new Date());
  check('同じ注文の通知が送り直されても、LINEは1回だけ', r.status === 200 && nb.sent.pushes.length === 1);
  r = await nb.handleShopifyOrder(body, hdr({ 'x-shopify-hmac-sha256': sign(body, 'wrong') }), new Date());
  check('署名が合わない通知は拒否する（401）', r.status === 401 && nb.sent.pushes.length === 1);
  const updBody = Buffer.from(JSON.stringify({ ...sampleOrder, id: 1 }));
  r = await nb.handleShopifyOrder(updBody, { 'x-shopify-hmac-sha256': sign(updBody), 'x-shopify-topic': 'orders/updated' }, new Date());
  check('注文作成以外の通知（orders/updated）では送らない', r.status === 200 && nb.sent.pushes.length === 1);

  const noKey = loadBot({ ORDER_NOTIFY_TO: 'Uowner' });
  r = await noKey.handleShopifyOrder(body, hdr(), new Date());
  check('SHOPIFY_WEBHOOK_SECRET が未設定なら受け付けない', r.status === 503 && noKey.sent.pushes.length === 0);
  const noTo = loadBot({ SHOPIFY_WEBHOOK_SECRET: WH_SECRET });
  r = await noTo.handleShopifyOrder(body, hdr(), new Date());
  check('ORDER_NOTIFY_TO が未設定なら送らない（Shopifyには200を返す）', r.status === 200 && noTo.sent.pushes.length === 0);
  const twoBot = loadBot({ ORDER_NOTIFY_TO: 'Uowner, Ustaff', SHOPIFY_WEBHOOK_SECRET: WH_SECRET });
  await twoBot.handleShopifyOrder(body, hdr(), new Date());
  check('通知先が2つなら2通送る', twoBot.sent.pushes.length === 2 && twoBot.sent.pushes[1].to === 'Ustaff');

  const idBot = loadBot();
  await idBot.handleEvent({ ...ev('通知ID確認', { type: 'user', userId: 'Uabc123' }), webhookEventId: 'id1', timestamp: Date.now() });
  check('「通知ID確認」と送ると、その人のユーザーIDを返す',
    idBot.sent.replies.length === 1 && idBot.sent.replies[0].messages[0].text.includes('Uabc123') && idBot.sent.replies[0].messages[0].text.includes('ORDER_NOTIFY_TO'));
  check('「通知ID確認」以外の文は通常の返信（IDは返さない）', !bot.buildReply('通知IDを確認したい').includes('ORDER_NOTIFY_TO'));

  console.log(`\n合格 ${pass} / ${pass + fail}`);
  process.exitCode = fail ? 1 : 0;
})();
