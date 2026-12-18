// シミクレール LINE公式アカウント 自動応答ボット
//
// 設計方針（戦略レポートより）:
//   1. 一般的なFAQ（送料・発送・支払い・返品・使い方・購入パスワード）→ 固定回答で即答
//   2. 効能・診断的な質問（ニキビに効く？等）→ 個人差がある旨の定型文で必ずかわす（AIに自由回答させない）
//   3. 健康被害の申告（かぶれ・赤み等）→ 受付メッセージだけ自動で返し、スタッフが受信箱から個別に返信する
//   4. 注文トラブル（未着・破損等）→ 同上、スタッフ対応に回す
//   5. 上記いずれにも一致しない場合のみ、簡易なフォールバック文を返す
//
// 医師・看護師へのエスカレーション経路は意図的に作っていない（05章の設計に準拠）。
// 3・4は受付メッセージだけを自動で返し、回答そのものはしない。
// LINE公式アカウントマネージャーの受信箱をスタッフが確認し、そこから直接返信する運用。
//
// 人手を減らすための追加機能（2026年11月）:
//   - 注文トラブルの受付文で、注文番号・名前・内容（破損・誤配送は写真）を最初にもらう
//   - スタッフ対応に回る返信には、営業時間外なら「翌営業日以降のご連絡」の一文を添える
//   - 健康被害の連絡が来たら、スタッフのLINEグループ等へすぐ通知する（STAFF_NOTIFY_TO）
//   - リッチメニューのボタン文言には、決まった返信を返す（MENU_REPLIES）
//   - カウンセリング予約：案内ページ・予約ページ（オンライン・対面）へ誘導。料金はオンライン＝購入済み無料／未購入3,300円、対面＝一律3,300円（当日施術は無料）
//   - 注文番号＋注文時のメールアドレス（または電話番号）が送られたら、Shopifyで配送状況を調べて返す
//     （SHOPIFY_SHOP / SHOPIFY_CLIENT_ID / SHOPIFY_CLIENT_SECRET が設定されているときだけ動く）
//   - シミクレールで注文が入ったら、オーナーの個人LINEへ通知する（ORDER_NOTIFY_TO / SHOPIFY_WEBHOOK_SECRET）

const line = require('@line/bot-sdk');
const express = require('express');
const holidayJp = require('@holiday-jp/holiday_jp');
const crypto = require('crypto');

const config = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const client = new line.messagingApi.MessagingApiClient({
  channelAccessToken: config.channelAccessToken,
});

const app = express();

// ---------------------------------------------------------------------------
// ルール定義
// 上から順に判定し、最初に一致したルールを採用する。
// 回答の数字（送料・発送日数・支払い方法・返品条件）は、Shopifyの設定と
// ポリシーページ（2026年11月時点）に合わせている。設定を変えたらここも直すこと。
// 変更後は `node test/run-tests.js` で判定が崩れていないか確認する。
// ---------------------------------------------------------------------------

const HOLD_MESSAGE =
  'お問い合わせありがとうございます。担当スタッフより確認のうえ、順次ご連絡いたします。';

// 注文トラブルの受付文：スタッフが聞き返さずに済むよう、必要な情報を最初にもらう
const ORDER_TROUBLE_MESSAGE =
  'お問い合わせありがとうございます。確認のため、ご注文番号・ご注文者のお名前・お困りの内容をこのトークにお送りください（破損・誤配送の場合は、商品の状態がわかる写真もあわせてお送りください）。\n' +
  '担当スタッフより確認のうえ、順次ご連絡いたします。';

// 配送状況の自動確認の案内（Shopify連携が設定されているときだけ添える）
const ORDER_LOOKUP_GUIDE =
  'ご注文済みの方は、ご注文番号とご注文時のメールアドレス（または電話番号）を1つのメッセージでお送りいただくと、配送状況を自動でお調べします。\n例：#1001 taro@example.com';

// ゼオスキンの「カウンセリング前に購入する」方法（購入後カウンセリング）の案内（2026-11 オーナーの方針）
const COUNSELING_FEE_TEXT = '3,300円';
const COUNSELING_FIRST_PURCHASE =
  '購入パスワードをお持ちでない方は、カート画面で「カウンセリング前に購入する」を選ぶと、先にご購入いただき、あとからカウンセリングを受けることもできます（3つの項目へのご同意が必要です）。\n' +
  'この方法でのお支払いは、クレジットカード・Apple Pay・Google Pay・Shop Payのみです（銀行振込はご利用いただけません）。\n' +
  'この場合、オンラインカウンセリング（LINEのビデオ通話）は無料です。ご注文から14日以内に、予約ページでご注文番号を添えてご予約ください（ご案内：https://simiclair.myshopify.com/pages/counseling）。カウンセリングのあとに発送いたします。\n' +
  '※ご来院での対面カウンセリングは、ご購入の有無にかかわらず3,300円（いしだ皮フ科・美容皮膚科でお支払い。当日施術を受けられた方は無料）です。\n' +
  '・カウンセリングの結果ご購入いただけない場合は、ゼオスキンの代金を全額返金いたします。\n' +
  '・14日以内にご予約がない場合や、お客様のご都合によるキャンセルの場合は、商品代金の3.6%＋500円を差し引いて返金いたします。';

// ポイント交換の脱毛チケット。金額・ポイント・期限・枚数は運用の台帳（Googleスプレッドシート）の「設定」と合わせる。
const HAIR_REMOVAL_TICKET_MESSAGE =
  'シミクレールで貯まったポイントは、いしだ皮フ科・美容皮膚科（東大宮）の医療レーザー脱毛で使える「脱毛チケット」と交換できます。\n' +
  '・1,000ポイントで、医療レーザー脱毛の施術料金（税込）から8,000円分\n' +
  '・有効期限は発行日から6か月、お一人さま1年に3枚まで\n' +
  '・医療ニードル（針）脱毛、麻酔代・剃毛代は対象外です。おつりは出ません\n\n' +
  '交換をご希望の場合は、会員登録のお名前（フルネーム）をこのトークにお送りください。担当スタッフがポイント残高を確認し、チケット番号をこのトークでお送りします。\n' +
  '※チケットの確認のため、お名前とチケット番号をいしだ皮フ科・美容皮膚科と共有します。\n' +
  '※医療脱毛は自由診療です。施術の内容・料金・主なリスクや副作用は、クリニックの医療脱毛のページをご確認ください。\n' +
  'https://ishidahihuka.jp/service/datsumou/';

// ポイントと会員ランク（Pointia）。2026-12-18 に Pointia の管理画面と Shopify の税設定で確認した内容：
//   判定基準＝購入金額（商品代金・税抜・送料抜・割引後。ポイント払い分と返金分は差し引く）／ローリング12か月／毎月1日0時に見直し／
//   即時ランクアップ＝有効（10万円を超えた注文は1%、支払い完了の直後にランクアップし、次の注文から2%）／有効期限365日。
// 設定を変えたら、ここと会員ページ（/pages/member 相当）も直すこと。
const POINT_MESSAGE =
  'シミクレールのポイントについてご案内します。\n' +
  'くわしくはこちら：https://simiclair.myshopify.com/pages/points\n\n' +
  '【貯まる】\n' +
  'ログインした状態でお買い物いただくと、お支払いが完了した時点で自動でポイントが付きます。\n' +
  '・1ポイント＝1円\n' +
  '・対象は「商品代金（税抜・送料抜）」です\n' +
  '・クーポンなどの割引後の金額が対象です\n' +
  '・ポイントでお支払いした分には、ポイントは付きません\n\n' +
  '【会員ランクと還元率】\n' +
  '・ローズクォーツ（会員登録）……1％\n' +
  '・アメジスト（直近12か月のご購入額10万円以上）……2％\n' +
  '例）税込22,000円の商品（税抜20,000円）の場合、ローズクォーツは200ポイント、アメジストは400ポイント\n\n' +
  '【使う】\n' +
  'お会計（チェックアウト）画面の「お支払い」欄に、お持ちのポイントが表示されます。適用するだけでお使いいただけます。\n' +
  '・送料のお支払いにも使えます\n' +
  '・「500ポイントだけ使う」のような一部だけの利用はできません。使う場合は、お支払い金額を上限に残高がまとめて充当され、残りは次回に持ち越されます\n' +
  '・使わずにご注文いただくこともできます\n\n' +
  '【有効期限】\n' +
  'ポイントは、付いた日から365日で失効します（付いた分ごとに期限があります）。\n\n' +
  '【返品・キャンセルのとき】\n' +
  '返金した金額の分だけ、付いたポイントが差し引かれます（付いたときと同じ還元率で計算します）。\n\n' +
  '【アメジスト（2％）になるタイミング】\n' +
  '・10万円は、直近12か月の「商品代金（税抜・送料抜・割引後）」の合計で数えます。ポイントでお支払いした分と、返品で返金された分は差し引きます（税込でおおよそ11万円分の商品が目安です）\n' +
  '・10万円を超えた「そのご注文」は1％で計算されます。お支払いが完了した直後にアメジストに上がり、その次のご注文から2％になります\n' +
  '例）これまでのご購入が税抜95,000円の方が、税抜20,000円の商品を購入 → このご注文は1％（200ポイント）、合計 税抜115,000円でアメジストに上がり、次のご注文から2％\n' +
  '・会員ランクは毎月1日に直近12か月のご購入額で見直します。合計が10万円を下回ると、ローズクォーツ（1％）に戻ります\n' +
  '・銀行振込のご注文は、ご入金が確認された時点で数えます。ログインせずにご購入された分は数えられない場合がありますので、ログインしてからお買い物ください\n\n' +
  '【脱毛チケットに交換】\n' +
  '貯まったポイントは、いしだ皮フ科・美容皮膚科の医療レーザー脱毛で使えるチケットに交換できます。1,000ポイントで、施術料金（税込）から8,000円分を差し引きます。\n' +
  'https://simiclair.myshopify.com/pages/datsumou-ticket';

const EFFICACY_TEMPLATE =
  '製品の効果や使用感には個人差があり、特定の症状や肌状態に合うかどうかについては断定的にお答えできません。\n' +
  '一般的な製品特徴は各商品ページをご確認ください。気になる症状がある場合や、妊娠・授乳中、肌が敏感な時期のご使用については、かかりつけの医療機関にご相談ください。';

const rules = [
  // --- 健康被害の申告：受付メッセージのみ返し、スタッフが受信箱から個別対応（最優先） ---
  {
    type: 'adverse_event',
    keywords: [
      'かぶれ', '赤み', '赤く', '腫れ', 'かゆ', '痒', 'アレルギー', '湿疹',
      '痛', 'ヒリヒリ', 'ピリピリ', 'ひりひり', 'ヒリ', 'ひり', 'つっぱ', '赤い', '発疹', 'ほてり', 'ほてる', '荒れ', 'ただれ', 'ブツブツ', 'ぶつぶつ', '炎症', 'しみる', 'チクチク', 'ちくちく',
    ],
    staff: true,
    notify: true,
    handle: () => HOLD_MESSAGE,
  },

  // --- ポイント交換の脱毛チケット（2026-12 オーナーの方針）：内容を案内し、交換はスタッフが受信箱から個別に対応する。
  // 「ポイント交換」が返品・交換の質問に、「予約」がカウンセリング予約に取られないよう、それらより先に判定する。
  {
    type: 'hair_removal_ticket',
    keywords: ['脱毛', 'チケット', 'ポイント交換', 'ポイントと交換', 'ポイントで交換', 'ポイントを交換', 'ポイントの交換'],
    // 「1000ポイント貯まったので交換お願いします」のように離れて書かれた場合も拾う（すべての組に1語ずつ含まれれば一致）
    allOf: [['ポイント', 'pt'], ['交換']],
    staff: true,
    handle: () => HAIR_REMOVAL_TICKET_MESSAGE,
  },

  // --- ポイント・会員ランク（2026-12）：仕組みを案内する。交換の希望は上の脱毛チケットのルールで先に拾う。
  // 「ポイントで支払えますか」が支払い方法に、「ポイントの使い方」が商品の使い方に取られないよう、それらより先に判定する。
  {
    type: 'faq_point',
    keywords: ['ポイント', 'ランク', 'アメジスト', 'ローズクォーツ', '還元', '会員特典', '1%', '2%', '1パーセント', '2パーセント'],
    handle: () => POINT_MESSAGE,
  },

  // --- カウンセリング予約：ボタンで注文済みか未購入かを選んでもらう（返信は counselingReply()）。
  // 予約の取り消し・変更は、スタッフが個別に対応するため注文トラブルの受付に回す（unless）。
  {
    type: 'counseling',
    keywords: ['カウンセリング', '予約', '対面', 'オンライン相談', 'オンラインで相談'],
    unless: ['キャンセル', '取り消', '取消', '変更', '変えたい', 'やめたい'],
    handle: () => counselingReply().text,
  },

  // --- 購入パスワード（医療機関専売品）：「パスワードを間違えた」を注文トラブルと誤判定しないよう先に判定 ---
  // お客様向けの返信では「医師」「診察」と書かず「カウンセリング」とする（2026-11 オーナーの方針）。
  // 判定用のキーワードの「診察」は、お客様が入力することがあるので残す。
  {
    type: 'faq_password',
    keywords: ['パスワード', '診察', '購入できない', '買えない', '先に進めない', '進めません', '進めない',
      '買い方', '購入方法', '購入の仕方', 'どうやったら買', 'どうすれば買', '専売', 'カートで', 'カートから'],
    handle: () =>
      'ゼオスキン（ZO SKIN HEALTH）は医療機関専売品のため、ご購入には購入パスワードが必要です。購入パスワードはカート画面の「ご購入手続きへ」の上に入力してください。\n\n' +
      '■以前ゼオスキンをご購入いただいた方\n' +
      'このトークに「以前購入しました」とお送りください。購入パスワードをお伝えします。\n\n' +
      '■はじめてご購入の方\n' +
      '初回のみカウンセリングが必要です（カウンセリングを受けた方に購入パスワードをお伝えしています）。\n' +
      COUNSELING_FIRST_PURCHASE + '\n\n' +
      `ご購入前にカウンセリングを受けたい方は、有料カウンセリング（${COUNSELING_FEE_TEXT}）をご利用いただけます。カウンセリングから30日以内にゼオスキンをご購入いただくと、${COUNSELING_FEE_TEXT}を商品代金から差し引きます。\n\n` +
      'カウンセリングのご予約は、メニューの「カウンセリング予約」からどうぞ。購入パスワードがご不明・入力できない場合は、このトークにその旨をお送りください。担当スタッフよりご連絡いたします。',
  },

  // --- 注文トラブル：受付メッセージのみ返し、スタッフが個別対応 ---
  {
    type: 'order_trouble',
    keywords: [
      '届かない', '届きません', '届いていない', '届いてない', '未着', '破損', '割れ', '漏れ',
      '間違', '違う商品', '違うもの', '別の商品', '誤配送', 'キャンセル', '不良品', '足りない', '少な', '取り消', '取消', '変更', '変えたい', '入っていない', '入ってない', '入っていません', '届いていません', 'つぶれ', '潰れ', '凹', '追跡', '動いていない', '動いてない',
      'まだ来', '来ない', '来てない', '来ません', 'へこ', 'やめたい', '違うのが', '2個届', '二重', '重複',
    ],
    staff: true,
    handle: () => ORDER_TROUBLE_MESSAGE + (orderLookupEnabled() ? '\n\n' + ORDER_LOOKUP_GUIDE : ''),
  },

  // --- 効能・体質の質問：定型文でかわす（医師・カウンセラーへの取り次ぎはしない） ---
  {
    type: 'efficacy_question',
    keywords: [
      '効き', '効く', '効果', '治', '改善', '消え', '薄く', '合います', '合うか', '合いますか',
      'ニキビ', 'にきび', 'シミ', '肝斑', 'くすみ', '毛穴', 'しわ', 'シワ', 'たるみ',
      '敏感肌', 'アトピー', '肌質', '乾燥肌', '脂性肌', '妊娠', '授乳', '副作用', 'おすすめ', 'オススメ', 'そばかす',
    ],
    // 「間に合いますか」（発送の質問）が「合いますか」に一致しないよう除外する
    unless: ['間に合'],
    handle: () => EFFICACY_TEMPLATE,
  },

  // --- FAQ：固定回答 ---
  {
    type: 'faq_shipping',
    keywords: ['送料', '配送料', '送り方', '海外', '国外', '離島', 'アメリカ', '外国'],
    handle: () =>
      '送料は全国一律1,000円（税込）です。1回のご注文の商品合計が15,000円（税込）以上の場合は送料無料です。配送は日本国内のみとなります。',
  },
  {
    type: 'faq_delivery_time',
    keywords: ['何日', 'いつ届', '届くまで', '発送', '到着', '届きますか', '届く',
      '出荷', 'どのくらいで届', 'どれくらいで届', 'どのくらいで来', 'どれくらいで来', 'どのくらいで着', 'どれくらいで着', '間に合', '明日まで', 'までに届', 'までに欲し', '着きますか', 'いつ着', 'に着く'],
    handle: () =>
      'ご入金（決済）の確認後、5営業日以内に発送いたします（土日祝・年末年始は休業日です）。発送時に追跡番号をメールでお知らせします。銀行振込の場合は、ご入金の確認後の発送となります。' +
      (orderLookupEnabled() ? '\n' + ORDER_LOOKUP_GUIDE : ''),
  },
  {
    type: 'faq_payment',
    keywords: [
      '支払', '払え', '払い', '決済', 'クレジット', 'クレカ', 'カード払', 'カードで', 'カード使', 'カードは使', '振込', '振り込', '振込先', '口座', '分割',
      'コンビニ', 'paypay', 'ペイペイ', 'apple pay', 'applepay', 'google pay', 'googlepay', 'shop pay', '代引', '代金引換', '後払', 'paypal', 'ペイパル', '銀行',
    ],
    handle: () =>
      'お支払い方法は、クレジットカード、Apple Pay、Google Pay、Shop Pay、銀行振込（前払い）です。\n' +
      '銀行振込の振込先は、ご注文後の画面とメールでご案内します。ご注文日から7日以内にお振込みください（振込手数料はお客様のご負担です）。\n' +
      '代金引換・後払い・コンビニ払い・PayPayは現在お取り扱いしておりません。\n' +
      '※ゼオスキンをカウンセリング前に購入する場合は、銀行振込はご利用いただけません。',
  },
  {
    type: 'faq_subscription',
    keywords: ['定期', '休止', '解約', 'スキップ', 'サブスク', '毎月'],
    handle: () => '現在、定期便（定期購入）のお取り扱いはございません。ご必要な都度、ご注文いただけますようお願いいたします。',
  },
  {
    type: 'faq_return',
    keywords: ['返品', '交換', '返送', '返せ', '返したい', '返金', '送り返'],
    handle: () =>
      '商品に不良・破損があった場合、またはご注文と異なる商品が届いた場合に限り、商品到着後7日以内にご連絡いただければ、交換または返金にて対応いたします（返送料は当社負担）。\n' +
      'お客様のご都合（肌に合わない、イメージ違い等）による返品・交換はお受けしておりません。\n' +
      'ご連絡の際は、ご注文番号・お名前と、不良や破損の状況がわかる写真をこのトークにお送りください。返送方法は当社よりご案内します（事前のご連絡なくご返送いただいた商品はお受けできない場合があります）。',
  },
  {
    type: 'faq_howto',
    keywords: ['使い方', '使用方法', '塗り方', '順番', '使う順', 'つける順', 'どっちが先', 'どちらが先', '先に使', '前に使', '後に使', 'あとに使', '使用量', '使う量', '朝と夜', '朝晩', '朝だけ', '夜だけ', 'どちらに使',
      'どれくらい使', 'どのくらい使', '1回に', '何回', 'どうやって使', '使っていい', '使ってもいい', '朝も使', '夜も使', 'の量', '量は'],
    handle: () =>
      '基本的な使用順序は「洗顔 → 化粧水 → 美容液 → クリーム → 日焼け止め（朝）」です。商品ごとの使用方法・使用量は各商品ページに記載していますので、あわせてご確認ください。',
  },
];

// 店名「シミクレール」に含まれる「シミ」で効能の定型文が返らないよう、
// 判定前に店名を取り除き、全角・半角や大文字・小文字の違いをそろえる。
// あわせて、キーワードを含むが問い合わせとは無関係な言葉（「ポイントカード」の「カード」、
// 「痛快」の「痛」、「変更点」の「変更」）も取り除き、誤検知を防ぐ。
const NEUTRAL_WORDS = ['ポイントカード', '痛快', '変更点'];

function normalize(text) {
  let t = text
    .normalize('NFKC')
    .replace(/シミクレール|simiclair/gi, '')
    .toLowerCase();
  for (const w of NEUTRAL_WORDS) t = t.split(w).join('');
  return t;
}

// キーワード一致でルールを判定する。unless の言葉を含む場合はそのルールを飛ばす。
function matchRule(text) {
  const t = normalize(text);
  for (const rule of rules) {
    if (rule.unless && rule.unless.some((w) => t.includes(w))) continue;
    if (rule.keywords.some((kw) => t.includes(kw.normalize('NFKC').toLowerCase()))) {
      return rule;
    }
    if (rule.allOf && rule.allOf.every((group) => group.some((kw) => t.includes(kw.normalize('NFKC').toLowerCase())))) {
      return rule;
    }
  }
  return null;
}

const FALLBACK_MESSAGE =
  'お問い合わせありがとうございます。内容を確認し、担当スタッフより順次ご連絡いたします。お急ぎの場合はお時間をいただく場合がございます。';

function ruleByType(type) {
  return rules.find((r) => r.type === type);
}

// ---------------------------------------------------------------------------
// 営業時間（平日10:00〜19:00、土日祝・年末年始は休業）
// サーバーの時刻設定に関係なく、日本時間で判定する。
// 年末年始の休業日は 12/29〜1/3 としている。変える場合は isYearEndHoliday を直す。
// ---------------------------------------------------------------------------

const BUSINESS_OPEN_HOUR = 10;
const BUSINESS_CLOSE_HOUR = 19;

const OUT_OF_HOURS_NOTE =
  '※ただいま営業時間外のため、担当スタッフからのご連絡は翌営業日以降となります（営業時間：平日10:00〜19:00、土日祝・年末年始を除く）。';

function jstParts(now) {
  const j = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return {
    y: j.getUTCFullYear(), m: j.getUTCMonth() + 1, d: j.getUTCDate(),
    dow: j.getUTCDay(), h: j.getUTCHours(), min: j.getUTCMinutes(),
  };
}

function isYearEndHoliday(m, d) {
  return (m === 12 && d >= 29) || (m === 1 && d <= 3);
}

function isBusinessDay(p) {
  if (p.dow === 0 || p.dow === 6) return false;
  if (isYearEndHoliday(p.m, p.d)) return false;
  // 日本時間の日付を文字列で渡す（Date を渡すとサーバーのタイムゾーンで日付がずれるおそれがある）
  const ymd = `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
  return !holidayJp.isHoliday(ymd);
}

function isBusinessHours(now) {
  const p = jstParts(now);
  return isBusinessDay(p) && p.h >= BUSINESS_OPEN_HOUR && p.h < BUSINESS_CLOSE_HOUR;
}

function formatJst(now) {
  const p = jstParts(now);
  return `${p.m}/${p.d} ${p.h}:${String(p.min).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// リッチメニュー（トーク画面下のボタン）
// ボタンを押すと、ここに書いた文言がお客様から送られる。文言はリッチメニューの設定と一字一句そろえること。
// 「商品を見る」はストアのトップページへのリンクなので、ボットには何も届かない。
// 「送料・お届けについて」「お支払い方法について」は以前のメニュー用。差し替え前の画像でも困らないよう残している。
// ---------------------------------------------------------------------------

const MENU_REPLIES = {
  '送料・お届けについて': () => ({
    type: 'menu_shipping',
    text: ruleByType('faq_shipping').handle() + '\n' + ruleByType('faq_delivery_time').handle(),
  }),
  // 「送料・お届け」と「お支払い方法」を1つにまとめたボタン（2026年11月〜。空いた場所は「商品を見る」のリンク）
  '送料・お支払いについて': () => ({
    type: 'menu_shipping_payment',
    text: ruleByType('faq_shipping').handle() + '\n' + ruleByType('faq_delivery_time').handle() + '\n\n' + ruleByType('faq_payment').handle(),
  }),
  'お支払い方法について': () => ({ type: 'menu_payment', text: ruleByType('faq_payment').handle() }),
  '返品・交換について': () => ({ type: 'menu_return', text: ruleByType('faq_return').handle() }),
  '専売品の購入方法': () => ({ type: 'menu_password', text: ruleByType('faq_password').handle() }),
  'ご注文状況の確認': () => (orderLookupEnabled()
    ? { type: 'menu_order_status', text: ORDER_LOOKUP_GUIDE.replace('ご注文済みの方は、', '') }
    : { type: 'menu_order_status', staff: true,
        text: 'ご注文番号とご注文者のお名前をこのトークにお送りください。担当スタッフより配送状況を確認のうえ、順次ご連絡いたします。' }),
  'カウンセリング予約': () => ({ ...counselingReply(), type: 'menu_counseling' }),
  'その他のお問い合わせ': () => ({
    type: 'menu_contact', staff: true,
    text: 'お問い合わせ内容をこのトークにお送りください。担当スタッフより確認のうえ、順次ご連絡いたします。',
  }),
};

// ---------------------------------------------------------------------------
// カウンセリング予約（2026-11 オーナーの方針）
// ・ゼオスキンを「カウンセリング前に購入する」で注文済みの方：オンラインカウンセリング無料（対面は購入の有無にかかわらず3,300円、当日施術は無料）
// ・未購入の方：有料3,300円（対面・オンラインとも）。30日以内にゼオスキンを購入すると3,300円を商品代金から差し引く
//   （カウンセリング後にスタッフが割引コードをLINEで送る）
//   対面：クリニックで支払い、予約申請フォーム（COUNSELING_FACE_URL）から申し込み。未設定ならこのトークで受け付ける
//   オンライン：Shopifyの商品「オンラインカウンセリング」を購入 → このトークで注文番号と希望日時3つ → スタッフが手入力で確定
// 予約はすべてこのトークで受け、スタッフが確定する（顧客向けの予約画面はない）。
// 「カウンセリング予約」には、まず注文済みか未購入かを2択のボタンで聞く。
// LINEのボタンテンプレートの上限：ボタンの文字は20字、本文は見出しありで60字、代わりの文（altText）は400字。
// ---------------------------------------------------------------------------

// 対面カウンセリングの予約申請フォーム（いしだ皮フ科のLINE。?type=counseling でカウンセリング区分を選んだ状態で開く）。
// 環境変数 COUNSELING_FACE_URL を https のURLにすると差し替え、none にするとフォームを案内せずこのトークで受け付ける。
const DEFAULT_COUNSELING_FACE_URL = 'https://liff.line.me/2011370154-91Vm3JOa?type=counseling';
const COUNSELING_FACE_URL = faceUrlFromEnv(process.env.COUNSELING_FACE_URL);
const ONLINE_COUNSELING_PRODUCT_URL = 'https://simiclair.myshopify.com/products/online-counseling';
const COUNSELING_FEE = COUNSELING_FEE_TEXT;
// 事前カウンセリングシートは、オンラインの予約ページ（LANE RESERVE）の中で入力してもらう（2026-12 オーナーの変更）。
// そのため、LINEの返信ではシートのページ・カードを案内しない。
// カウンセリングの案内ページ（料金・受け方・予約をまとめたページ。LINEの返信は短くしてここへ誘導する）
const COUNSELING_GUIDE_URL = 'https://simiclair.myshopify.com/pages/counseling';
const COUNSELING_ONLINE_TEXT = 'オンラインカウンセリングの予約';
// オンラインカウンセリングの空き枠予約ページ（LANE RESERVE。店が開放した日時の空き15分枠から選ぶ）
const COUNSELING_ONLINE_BOOKING_URL = 'https://monshin.ishidahihuka.jp/cs/';
const COUNSELING_ORDERED_TEXT = 'カウンセリング予約（注文済み）';
const COUNSELING_NEW_TEXT = 'カウンセリング予約（未購入）';

function faceUrlFromEnv(v) {
  if (v && /^(none|off)$/i.test(v.trim())) return null;
  return validUrl(v) || DEFAULT_COUNSELING_FACE_URL;
}

function validUrl(u) {
  return u && /^https:\/\/\S+$/.test(u.trim()) && u.trim().length <= 1000 ? u.trim() : null;
}

const COUNSELING_DURATION_NOTE =
  'カウンセリングは10分程度です。時間内に終わらないご相談は、LINEで続きをお受けするか、次の枠をご予約いただきます。';

// オンラインカウンセリング（LINEのビデオ通話）の事前準備
const ONLINE_PREP =
  '【オンラインカウンセリング（LINEのビデオ通話）の事前準備】\n' +
  '・LINEアプリを最新版にしてください\n' +
  '・通信の安定した明るい場所で、正面から顔が映るようにしてください\n' +
  '・当日はご予約の時刻に、こちらからLINEの「通話リクエスト」をお送りします。トーク内の案内をタップして通話を開始してください（こちらから直接お電話をおかけすることはできません）';

const COUNSELING_ORDERED_MESSAGE =
  'ゼオスキンをカウンセリング前にご購入いただいた方は、オンラインカウンセリング（LINEのビデオ通話）は無料です。ご来院での対面カウンセリングは、ご購入の有無にかかわらず3,300円（当日施術を受けられた方は無料）です。\n' +
  'ご注文から14日以内に、次のどちらかからご予約ください。\n' +
  '・オンライン：予約ページで空いている日時を選んでご予約ください（事前カウンセリングシートも予約ページの中でご入力いただけます）。\n' + COUNSELING_ONLINE_BOOKING_URL + '\n' +
  '・対面（いしだ皮フ科・美容皮膚科）：' + (COUNSELING_FACE_URL ? '予約申請フォームからお申し込みください。\n' + COUNSELING_FACE_URL : 'このトークに「対面希望」とご希望の日時を3つお送りください。') + '\n' +
  'ご予約のあと、ご注文番号をこのトークにお送りください。\n' +
  COUNSELING_DURATION_NOTE + '\n\n' + ONLINE_PREP;

function counselingNewMessage() {
  const face = COUNSELING_FACE_URL
    ? `・対面（いしだ皮フ科・美容皮膚科）：ご購入の有無にかかわらず${COUNSELING_FEE}をクリニックでお支払いください（当日施術を受けられた方は無料）。こちらの予約申請フォームからお申し込みください。\n${COUNSELING_FACE_URL}`
    : `・対面（いしだ皮フ科・美容皮膚科）：ご購入の有無にかかわらず${COUNSELING_FEE}をクリニックでお支払いください（当日施術を受けられた方は無料）。このトークに「対面希望」とご希望の日時を3つお送りください。`;
  return [
    'まだご購入されていない方は、次の2つの方法からお選びいただけます。',
    '',
    '【1】ゼオスキンを先に購入する（オンラインカウンセリング無料）',
    'カート画面で「カウンセリング前に購入する」を選んでご購入ください（3つの項目へのご同意が必要です）。',
    '・ご注文から14日以内に、このトークでご注文番号を添えてカウンセリングをご予約ください。カウンセリングのあとに発送いたします',
    '・カウンセリングの結果ご購入いただけない場合は、ゼオスキンの代金を全額返金いたします',
    '・14日以内にご予約がない場合や、お客様のご都合によるキャンセルの場合は、商品代金の3.6%＋500円を差し引いて返金いたします',
    '・お支払いはクレジットカード・Apple Pay・Google Pay・Shop Payのみです（銀行振込はご利用いただけません）',
    '',
    `【2】有料カウンセリング（${COUNSELING_FEE}）`,
    `カウンセリングから30日以内にゼオスキンをご購入いただくと、${COUNSELING_FEE}を商品代金から差し引きます（カウンセリングのあとに、担当者から割引コードをこのトークでお送りします）。`,
    `・オンライン（LINEのビデオ通話）：こちらの商品ページでお支払いのうえ（銀行振込はご利用いただけません）、予約ページで空いている日時を選んでご予約ください（ご注文番号はこのトークにお送りください）。\n${ONLINE_COUNSELING_PRODUCT_URL}\n予約ページ：${COUNSELING_ONLINE_BOOKING_URL}`,
    face,
    '',
    COUNSELING_DURATION_NOTE,
  ].join('\n');
}

// 「カウンセリング予約」：短い説明と、「ご案内・料金を見る」「オンラインの予約」「対面の予約」の3つのボタンを返す。
// （2026-12 オーナーの指示で「事前シートを入力（必須）」のボタンは外した）
const COUNSELING_FLOW_URL = COUNSELING_GUIDE_URL + '#flow';
function counselingReply() {
  const text =
    'カウンセリング（10分程度）の料金・受け方は「ご案内・料金を見る」からご確認ください。\n' +
    'ご予約は、下のボタンからオンライン・対面をお選びください。';
  const template = {
    type: 'template',
    altText: `カウンセリングのご案内・料金：${COUNSELING_GUIDE_URL} ／ オンラインの予約：${COUNSELING_ONLINE_BOOKING_URL}` +
      (COUNSELING_FACE_URL ? ` ／ 対面の予約：${COUNSELING_FACE_URL}` : ''),
    template: {
      type: 'buttons', title: 'カウンセリングのご予約', text: 'ご案内を見て、ご希望の方法でご予約ください。',
      actions: [
        { type: 'uri', label: 'ご案内・料金を見る', uri: COUNSELING_GUIDE_URL },
        { type: 'uri', label: 'オンラインの予約', uri: COUNSELING_ONLINE_BOOKING_URL },
        { type: 'uri', label: '対面の予約', uri: COUNSELING_FACE_URL || COUNSELING_FLOW_URL },
      ],
    },
  };
  return { type: 'counseling', text, messages: [{ type: 'text', text }, template] };
}

// オンラインカウンセリングの予約（空き枠を選ぶ予約ページができるまでは、このトークで受け付ける）
const COUNSELING_ONLINE_MESSAGE =
  'オンラインカウンセリング（LINEのビデオ通話・10分程度）は、予約ページで空いている日時を選んでご予約ください。事前カウンセリングシートも予約ページの中でご入力いただけます。その場で予約が確定し、確認のメールが届きます。\n' +
  COUNSELING_ONLINE_BOOKING_URL + '\n' +
  'まだご購入されていない方は、料金（3,300円）のお支払い方法を案内ページでご確認ください。\n' +
  COUNSELING_GUIDE_URL;

// 2択のボタンの返事（ボタンが送る文字と完全一致）
function matchCounselingChoice(text) {
  const key = text.normalize('NFKC').trim();
  if (key === COUNSELING_ONLINE_TEXT.normalize('NFKC')) {
    return { type: 'counseling_online', staff: true, text: COUNSELING_ONLINE_MESSAGE, messages: [{ type: 'text', text: COUNSELING_ONLINE_MESSAGE }] };
  }
  if (key === COUNSELING_ORDERED_TEXT.normalize('NFKC')) {
    return { type: 'counseling_ordered', staff: true, text: COUNSELING_ORDERED_MESSAGE, messages: [{ type: 'text', text: COUNSELING_ORDERED_MESSAGE }] };
  }
  if (key === COUNSELING_NEW_TEXT.normalize('NFKC')) {
    const text = counselingNewMessage();
    return { type: 'counseling_new', text, messages: [{ type: 'text', text }] };
  }
  return null;
}

// カウンセリングの予約内容（注文番号・希望日時）が送られてきたか。
// 2択を選んだあと（30分以内）か、本文に予約らしい言葉がある場合に、日時か注文番号が入っていれば予約の申し込みとみなす。
const COUNSELING_PENDING_MS = 30 * 60 * 1000;
const pendingCounseling = new Map();
function rememberCounseling(userId, sentAt) {
  if (userId) pendingCounseling.set(userId, sentAt);
}
function counselingPending(userId, sentAt) {
  const at = userId && pendingCounseling.get(userId);
  return Boolean(at) && sentAt - at <= COUNSELING_PENDING_MS;
}
const DATE_LIKE = /\d{1,2}\s*[\/月]\s*\d{1,2}|\d{1,2}\s*(時|:\d{2})|[月火水木金土日]曜/;
const COUNSELING_HINT = /カウンセリング|予約|希望|対面|オンライン/;
function isCounselingRequest(text, pending) {
  const t = text.normalize('NFKC');
  const hasDate = DATE_LIKE.test(t);
  const hasOrder = /#\s*\d{3,}|注文番号/.test(t);
  if (pending) return hasDate || hasOrder;
  return hasDate && COUNSELING_HINT.test(t);
}
const COUNSELING_REQUEST_RECEIVED =
  'カウンセリングのご予約内容を承りました。担当者が確認し、このトークで日時をご連絡します。\n' +
  '（ご注文番号・ご希望の方法・ご希望の日時3つに漏れがあれば、続けてお送りください）';

function matchMenu(text) {
  const key = text.normalize('NFKC').trim();
  for (const label of Object.keys(MENU_REPLIES)) {
    if (label.normalize('NFKC') === key) return MENU_REPLIES[label]();
  }
  return null;
}

// ---------------------------------------------------------------------------
// 配送状況の自動確認（Shopify）
// 他人の注文が見えないよう、注文番号に加えて、注文時のメールアドレスか電話番号が一致したときだけ答える。
// 見つからない場合と一致しない場合は同じ返信にする（どちらか分からないようにするため）。
// メールアドレス・電話番号はログに出さない。
// ---------------------------------------------------------------------------

const SHOPIFY_SHOP = process.env.SHOPIFY_SHOP; // 例：ehhk60-bq（.myshopify.com の前の部分）
const SHOPIFY_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID;
const SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET;
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-10';

function orderLookupEnabled() {
  return Boolean(SHOPIFY_SHOP && SHOPIFY_CLIENT_ID && SHOPIFY_CLIENT_SECRET);
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_RE = /(?<![\d#])(?:\+?81[-\s]?|0)\d{1,4}[-\s]?\d{1,4}[-\s]?\d{3,4}(?!\d)/;

// 電話番号を「0から始まる国内の数字だけ」の形にそろえる（+81 90-1234-5678 → 09012345678）
function normalizePhone(s) {
  if (!s) return null;
  let d = String(s).normalize('NFKC').replace(/\D/g, '');
  if (d.startsWith('81') && (d.length === 11 || d.length === 12)) d = '0' + d.slice(2);
  return d.length === 10 || d.length === 11 ? d : null;
}

// 注文番号・メールアドレス・電話番号を読み取る（全角・半角、「〜です」などの語尾、区切りの揺れに対応）
// explicit：注文番号だと分かる書き方か（#1001、注文番号1001、No.1001、1001番、数字だけのメッセージ）。
//   「15000円以上で送料無料？」のような金額を注文番号と取り違えないよう、連絡先がないときはこれを条件にする。
function parseOrderParts(text) {
  let rest = text.normalize('NFKC')
    .replace(/(\d)[‐‑‒–—―ー−ｰ~〜](?=\d)/g, '$1-')           // 電話番号の「ー」「〜」などをハイフンに
    .replace(/#\s?(\d{4,7})(?=[A-Za-z])/g, '#$1 ')          // 「#1001taro@…」のように続けて書かれた場合
    .replace(/#\s?(\d{14,18})(?!\d)/g, (m, run) => {          // 「#100109012345678」のように電話番号と続けて書かれた場合
      for (let n = 4; n <= 7; n++) {                             // 残りが0から始まる10〜11桁（電話番号）になる切れ目で分ける
        const tail = run.slice(n);
        if (tail[0] === '0' && (tail.length === 10 || tail.length === 11)) return `#${run.slice(0, n)} ${tail}`;
      }
      return m;
    });
  const emailMatch = rest.match(EMAIL_RE);
  const email = emailMatch ? emailMatch[0].toLowerCase() : null;
  if (emailMatch) rest = rest.replace(emailMatch[0], ' ');
  let phone = null;
  const phoneMatch = rest.match(PHONE_RE);
  if (phoneMatch) {
    phone = normalizePhone(phoneMatch[0]);
    if (phone) rest = rest.replace(phoneMatch[0], ' ');
  }
  const hash = rest.match(/#\s?(\d{4,7})(?!\d)/);
  const plain = rest.match(/(?<!\d)(\d{4,7})(?!\d)/);
  const orderMatch = hash || plain;
  const bare = rest.replace(/[\s、。,.!！?？:：]/g, '');
  const explicit = Boolean(hash) || (Boolean(plain) && (/注文|no\.?\s?\d|番号|\d番/i.test(rest) || /^\d{4,7}(です)?$/.test(bare)));
  return { orderNumber: orderMatch ? orderMatch[1] : null, email, phone, explicit };
}

// 「注文番号」と「メールアドレスまたは電話番号」が両方含まれているときだけ、確認の依頼とみなす
function parseOrderLookup(text) {
  const p = parseOrderParts(text);
  if (!p.orderNumber || (!p.email && !p.phone)) return null;
  return { orderNumber: p.orderNumber, email: p.email, phone: p.phone };
}

// 2回に分けて送られた場合（先に「#1001」、あとで連絡先）のため、注文番号だけを15分間覚えておく。
// 覚えるのは注文番号だけで、メールアドレス・電話番号は保存しない。サーバーが再起動すると消える。
const PENDING_MS = 15 * 60 * 1000;
const pendingOrders = new Map();
// 時刻は、お客様がLINEで送った時刻（Webhookの timestamp）で比べる。
// LINEの再送で届く順番が入れ替わっても、連絡先が注文番号より後に送られたときだけ組み合わせる。
function rememberOrder(userId, orderNumber, sentAt) {
  if (userId) pendingOrders.set(userId, { orderNumber, at: sentAt });
}
function takePendingOrder(userId, sentAt) {
  const p = userId && pendingOrders.get(userId);
  if (!p) return null;
  if (sentAt < p.at) return null;                    // 注文番号より前に送られた連絡先には使わない（番号は残す）
  pendingOrders.delete(userId);
  return sentAt - p.at <= PENDING_MS ? p.orderNumber : null;
}

const ORDER_NEED_CONTACT = (n) =>
  `ご注文 #${n} の配送状況をお調べします。ご注文時のメールアドレスまたは電話番号をお送りください。`;
const ORDER_NEED_NUMBER =
  '配送状況をお調べするには、ご注文番号もお送りください（例：#1001 taro@example.com）。ご注文番号はご注文確認メールに記載しています。';

let shopifyToken = null;
let shopifyTokenExpiresAt = 0;

// Dev Dashboard のアプリの client ID / secret から、24時間有効な読み取り用トークンを取得する（client credentials grant）
async function getShopifyToken() {
  if (shopifyToken && Date.now() < shopifyTokenExpiresAt - 60 * 1000) return shopifyToken;
  const res = await fetch(`https://${SHOPIFY_SHOP}.myshopify.com/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: SHOPIFY_CLIENT_ID,
      client_secret: SHOPIFY_CLIENT_SECRET,
    }),
  });
  if (!res.ok) throw new Error(`Shopify token request failed: ${res.status}`);
  const body = await res.json();
  shopifyToken = body.access_token;
  shopifyTokenExpiresAt = Date.now() + body.expires_in * 1000;
  return shopifyToken;
}

const ORDER_QUERY = `query ($q: String!) {
  orders(first: 1, query: $q) {
    nodes {
      name email phone cancelledAt displayFinancialStatus displayFulfillmentStatus
      shippingAddress { phone }
      fulfillments(first: 5) { status trackingInfo(first: 3) { company number url } }
    }
  }
}`;

async function findOrderInShopify(orderNumber) {
  const res = await fetch(`https://${SHOPIFY_SHOP}.myshopify.com/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await getShopifyToken() },
    body: JSON.stringify({ query: ORDER_QUERY, variables: { q: `name:${orderNumber}` } }),
  });
  if (!res.ok) throw new Error(`Shopify GraphQL request failed: ${res.status}`);
  const body = await res.json();
  if (body.errors && body.errors.length) throw new Error('Shopify GraphQL errors: ' + body.errors.map((e) => e.message).join('; '));
  const order = body.data.orders.nodes[0];
  // 検索は前方一致などで別の注文が返ることがあるため、注文番号が完全に一致するものだけ使う
  return order && order.name === `#${orderNumber}` ? order : null;
}

function orderMatchesContact(order, { email, phone }) {
  if (email && order.email && order.email.toLowerCase() === email) return true;
  if (phone) {
    const phones = [order.phone, order.shippingAddress && order.shippingAddress.phone].map(normalizePhone);
    if (phones.includes(phone)) return true;
  }
  return false;
}

// 配送会社の名前をそろえ、追跡URLが入っていないときは各社の追跡ページを組み立てる。
// Shopify やプラスシッピングが入れる名前（「Yamato (JA)」など）は、お客様向けに日本語の社名で表示する。
const CARRIERS = [
  { name: 'ヤマト運輸', match: /yamato|kuroneko|ヤマト|クロネコ|宅急便|ネコポス/i,
    url: (n) => `https://jizen.kuronekoyamato.co.jp/jizen/servlet/crjz.b.NQ0010?id=${n}` },
  { name: '佐川急便', match: /sagawa|佐川|飛脚/i,
    url: (n) => `https://k2k.sagawa-exp.co.jp/p/web/okurijosearch.do?okurijoNo=${n}` },
  { name: '日本郵便', match: /japan\s*post|jp\s*post|日本郵便|ゆうパック|ゆうパケット|クリックポスト|郵便/i,
    url: (n) => `https://trackings.post.japanpost.jp/services/srv/search/direct?reqCodeNo1=${n}&locale=ja` },
];

function trackingLines(t) {
  const carrier = CARRIERS.find((c) => c.match.test(t.company || ''));
  const name = carrier ? carrier.name : (t.company || '－');
  const number = String(t.number).normalize('NFKC').replace(/[^0-9A-Za-z]/g, '');
  const url = t.url || (carrier && number ? carrier.url(number) : null);
  const lines = [`配送会社：${name}／追跡番号：${t.number}`];
  if (url) lines.push(`配送状況：${url}`);
  return lines;
}

function describeOrder(order) {
  const lines = [`ご注文 ${order.name} の状況をお知らせします。`];
  if (order.cancelledAt) {
    lines.push('このご注文はキャンセル済みです。');
    return lines.join('\n');
  }
  const pay = order.displayFinancialStatus;
  if (pay === 'PENDING') lines.push('お支払い：お振込みの確認待ちです。ご注文日から7日以内にお振込みください。');
  else if (pay === 'REFUNDED') lines.push('お支払い：返金済みです。');
  else if (pay === 'VOIDED' || pay === 'EXPIRED') lines.push('お支払い：お手続きが完了していません。');
  else lines.push('お支払い：確認済みです。');

  const ship = order.displayFulfillmentStatus;
  const tracking = (order.fulfillments || [])
    .flatMap((f) => f.trackingInfo || [])
    .filter((t) => t && t.number);
  if (ship === 'FULFILLED' || ship === 'PARTIALLY_FULFILLED') {
    lines.push(ship === 'FULFILLED' ? '発送：発送済みです。' : '発送：一部の商品を発送済みです。残りの商品は準備ができ次第発送いたします。');
    for (const t of tracking) lines.push(...trackingLines(t));
    if (!tracking.length) lines.push('追跡番号は発送完了のメールでご確認ください。');
  } else if (pay === 'PENDING') {
    lines.push('発送：お振込みの確認後、5営業日以内に発送いたします。');
  } else {
    lines.push('発送：準備中です。ご入金（決済）の確認後、5営業日以内に発送いたします（土日祝・年末年始は休業日です）。');
  }
  return lines.join('\n');
}

const ORDER_NOT_FOUND_MESSAGE =
  'ご入力いただいたご注文番号と、メールアドレス（または電話番号）に一致するご注文が見つかりませんでした。ご注文時のメールアドレス・電話番号をご確認のうえ、もう一度お送りください。\n' +
  'お困りの場合は、その旨をこのトークにお送りいただければ、担当スタッフよりご連絡いたします。';
const ORDER_LOOKUP_ERROR_MESSAGE =
  'ただいま配送状況を自動でお調べできませんでした。担当スタッフより確認のうえ、順次ご連絡いたします。';
const ORDER_LOOKUP_LIMIT_MESSAGE =
  '確認のご依頼が続いたため、自動でのお調べを一時的に止めています。担当スタッフより確認のうえ、順次ご連絡いたします。';

// 同じ人からの確認は10分に5回まで（他人の注文を総当たりで探す使い方を防ぐ）
const LOOKUP_LIMIT = 5;
const LOOKUP_WINDOW_MS = 10 * 60 * 1000;
const lookupHistory = new Map();

function allowLookup(userId, now) {
  const key = userId || 'unknown';
  const recent = (lookupHistory.get(key) || []).filter((t) => now.getTime() - t < LOOKUP_WINDOW_MS);
  if (recent.length >= LOOKUP_LIMIT) {
    lookupHistory.set(key, recent);
    return false;
  }
  recent.push(now.getTime());
  lookupHistory.set(key, recent);
  return true;
}

async function lookupOrder(req, ctx) {
  if (!allowLookup(ctx.userId, ctx.now)) return { type: 'order_lookup_limited', staff: true, text: ORDER_LOOKUP_LIMIT_MESSAGE };
  try {
    const order = await (ctx.findOrder || findOrderInShopify)(req.orderNumber);
    if (!order || !orderMatchesContact(order, req)) return { type: 'order_lookup_not_found', text: ORDER_NOT_FOUND_MESSAGE };
    return { type: 'order_lookup', text: describeOrder(order) };
  } catch (err) {
    console.error('配送状況の確認に失敗しました:', err.message);
    return { type: 'order_lookup_error', staff: true, text: ORDER_LOOKUP_ERROR_MESSAGE };
  }
}

// ---------------------------------------------------------------------------
// 返信の組み立て
// ---------------------------------------------------------------------------

// 配送状況の確認以外の返信を決める（同期処理）。
// ---------------------------------------------------------------------------
// 購入歴のある方への購入パスワードの案内（2026-12 オーナーの指示）
// 「以前購入した」「リピート」などと言ってきた方には、購入パスワードをそのまま伝える。
// パスワードは公開リポジトリに載せないため、Render の環境変数 ZO_PURCHASE_PASSWORD に置く。
// 未設定のときは、スタッフがこのトークで伝える（受付の返信だけ返す）。
// ---------------------------------------------------------------------------
const ZO_PURCHASE_PASSWORD = (process.env.ZO_PURCHASE_PASSWORD || '').trim();
const REPEAT_BUYER = /購入歴|購入履歴|買ったことが|買った事が|購入したことが|購入した事が|(以前|前に|過去に|昔|先月|去年|昨年|前回|この前).{0,20}(購入|買|注文|使|利用)|前回|リピート|[2-9２-９]回目|二回目|三回目|[2-9２-９]度目|二度目|何度か|何度も|何回か|何回も|再購入|追加購入|追加で(購入|注文|買)|いつも(購入|買|注文|使|利用)|(ずっと|継続して|継続で)(購入|買|使)|継続購入|愛用|(購入|注文)して(い|ま)す|買ってい|買ってま|使っています|使ってます|もう一度(購入|買|注文)|また(購入|買|注文)|カウンセリング(を)?受け(た|まし|てい|て)|カウンセリング済|(いしだ|石田)(皮膚科|皮フ科|ひふ科|美容皮膚科)?.{0,8}(通って|通院|受診|患者)|パスワード(を|が)?(忘|わす)れ|以前の(購入)?パスワード|前の(購入)?パスワード/;
const PASSWORD_CONTEXT = /パスワード|ゼオ|zo ?skin|専売|購入方法|買い方|購入の仕方|購入できない|買えない/;

function isRepeatBuyer(text) {
  return REPEAT_BUYER.test(text.normalize('NFKC').toLowerCase());
}

function passwordRepeatReply() {
  if (!ZO_PURCHASE_PASSWORD) {
    return {
      type: 'faq_password_repeat', staff: true,
      text: 'いつもご利用いただきありがとうございます。購入パスワードは、担当スタッフよりこのトークでお知らせします。少々お待ちください。',
    };
  }
  return {
    type: 'faq_password_repeat',
    text: 'いつもご利用いただきありがとうございます。\n' +
      `ゼオスキンの購入パスワードは「${ZO_PURCHASE_PASSWORD}」です。\n` +
      'カート画面の「ご購入手続きへ」の上の欄に入力してください。\n' +
      'ご不明な点があれば、このトークにお送りください。',
  };
}

function planReply(userText) {
  const rule = matchRule(userText);
  // 購入歴のある方がパスワード・ゼオスキンについて聞いてきたら、パスワードを伝える（注文トラブル・健康被害は除く）
  if (isRepeatBuyer(userText) && PASSWORD_CONTEXT.test(userText.normalize('NFKC').toLowerCase()) &&
      !(rule && ['adverse_event', 'order_trouble'].includes(rule.type))) {
    return passwordRepeatReply();
  }
  // 健康被害は何より先に扱う（メニューや注文確認の文言に混ざっていても見落とさない）
  if (rule && rule.type === 'adverse_event') {
    return { type: rule.type, staff: true, notify: true, text: rule.handle(userText) };
  }
  const menu = matchMenu(userText);
  if (menu) return menu;
  const choice = matchCounselingChoice(userText);
  if (choice) return choice;
  if (rule && rule.type === 'counseling') return counselingReply();
  if (!rule) return { type: 'fallback', staff: true, text: FALLBACK_MESSAGE };
  return { type: rule.type, staff: Boolean(rule.staff), notify: Boolean(rule.notify), text: rule.handle(userText) };
}

function withHoursNote(reply, now) {
  if (!reply.staff || isBusinessHours(now)) return reply;
  const text = reply.text + '\n' + OUT_OF_HOURS_NOTE;
  const messages = reply.messages && reply.messages.map((m, i) => (i === 0 && m.type === 'text' ? { ...m, text } : m));
  return { ...reply, text, ...(messages ? { messages } : {}) };
}

// 1通のメッセージへの返信を決める。ctx: { now, userId, findOrder（試験用） }
// ---------------------------------------------------------------------------
// 失礼にならないための「返信しない」ルール（2026-11 オーナーの指摘）
// 1) お礼・あいづちだけのメッセージ（「ありがとうございました」「了解しました」など）には返信しない。
// 2) スタッフ対応に回した会話の途中（最後のメッセージから STAFF_QUIET_HOURS 時間以内）は、
//    お客様の返答に自動返信を一切出さない（受付文・よくある質問・配送状況の確認も出さない。スタッフが受信箱から返す）。
//    返すのは、リッチメニューのボタンとカウンセリングの決まったボタンを押したときだけ。
//    健康被害の連絡は、返信は控えても、スタッフへの通知（設定時）は行う。
// 記録はサーバーのメモリ上だけ（再起動で消える。消えた場合は受付の返信が1回出るだけ）。
// ---------------------------------------------------------------------------

const STAFF_QUIET_MS = (Number(process.env.STAFF_QUIET_HOURS) > 0 ? Number(process.env.STAFF_QUIET_HOURS) : 24) * 60 * 60 * 1000;
const staffConversation = new Map();   // userId → 最後のメッセージの時刻

function inStaffConversation(userId, sentAt) {
  const at = userId && staffConversation.get(userId);
  return Boolean(at) && sentAt - at <= STAFF_QUIET_MS;
}

const COURTESY_WORDS = [
  'ありがとうございました', 'ありがとうございます', 'ありがとう', '有難うございました', '有難うございます', '有り難うございます',
  'どうもありがとう', 'どうも', 'たすかりました', '助かりました', '助かります',
  '了解しました', '了解です', '了解', '承知しました', '承知いたしました', '承知です', 'かしこまりました',
  'わかりました', '分かりました', '確認しました', '確認いたしました', '確認です',
  'よろしくお願いいたします', 'よろしくお願い致します', 'よろしくお願いします', '宜しくお願いいたします', '宜しくお願い致します', '宜しくお願いします',
  'お願いいたします', 'お願い致します', 'お願いします', 'よろしくです', 'よろしく',
  '失礼いたします', '失礼します', 'お疲れ様です', 'おつかれさまです',
  'はい', 'ok', 'okです', 'おけ', 'りょうかい', 'さんきゅー', 'thanks', 'thank you', 'thx',
];
// お礼・あいづちだけでできているか（ほかに質問や内容が入っていれば false）
function isCourtesyOnly(text) {
  let t = text.normalize('NFKC').toLowerCase();
  // 「ご連絡ありがとうございました」「ご丁寧に本当にありがとうございます」なども、お礼だけとみなす
  t = t.replace(/(ご|お)?(連絡|対応|丁寧|返信|回答|案内|説明|確認|手配|教えて)(いただき|頂き|くださり|下さり|に)?(本当に|ほんとうに|大変|誠に)?(?=ありがとう|有難う|有り難う)/gu, '').replace(/(本当に|ほんとうに|大変|誠に)(?=ありがとう|有難う|有り難う)/gu, '');
  for (const w of [...COURTESY_WORDS].sort((a, b) => b.length - a.length)) t = t.split(w.toLowerCase()).join('');
  t = t.replace(/[\s。、，,.．!！?？〜~ー…・:：;；()（）「」『』\[\]【】w笑]+/gu, '').replace(/\p{Extended_Pictographic}|️|‍/gu, '');
  t = t.replace(/^(です|でした|ございます|ます|ね|よ|ー)+$/u, '');
  return t.length === 0 && text.trim().length > 0;
}

// メニューのボタンや、お客様が決まった文字を送る操作への返信は、会話の途中でも返す
const ALWAYS_REPLY_TYPES = new Set(['counseling_ordered', 'counseling_new', 'counseling_online']);

async function respond(userText, ctx = {}) {
  const now = ctx.now || new Date();
  const sentAt = ctx.sentAt || now.getTime();
  const userId = ctx.userId;
  if (isCourtesyOnly(userText)) {
    if (inStaffConversation(userId, sentAt)) staffConversation.set(userId, sentAt);
    return { type: 'courtesy', silent: true, text: '' };
  }
  const reply = await respondInner(userText, ctx);
  const ongoing = inStaffConversation(userId, sentAt);
  if (userId && (reply.staff || ongoing)) staffConversation.set(userId, sentAt);
  const isMenu = reply.type.startsWith('menu_') || ALWAYS_REPLY_TYPES.has(reply.type);
  if (ongoing && !isMenu) {
    // 会話の途中：お客様の返答には自動返信しない（健康被害の通知はそのまま）
    return { ...reply, silent: true, suppressedType: reply.type };
  }
  return reply;
}

const PASSWORD_PENDING_MS = 30 * 60 * 1000;
const pendingPassword = new Map();   // userId → パスワードの案内を返した時刻

async function respondInner(userText, ctx = {}) {
  const now = ctx.now || new Date();
  const sentAt = ctx.sentAt || now.getTime();   // お客様が送った時刻（LINEの timestamp）
  let reply = planReply(userText);
  if (reply.type === 'faq_password' || reply.type === 'menu_password') {
    if (ctx.userId) pendingPassword.set(ctx.userId, sentAt);
  } else if (ctx.userId && isRepeatBuyer(userText) && !['adverse_event', 'order_trouble', 'faq_password_repeat'].includes(reply.type)) {
    const at = pendingPassword.get(ctx.userId);
    if (at && sentAt - at <= PASSWORD_PENDING_MS) reply = passwordRepeatReply();
  }
  if (reply.type === 'faq_password_repeat' && ctx.userId) pendingPassword.delete(ctx.userId);
  if (reply.type === 'counseling_ordered' || reply.type === 'counseling_new' || reply.type === 'counseling_online') {
    rememberCounseling(ctx.userId, sentAt);
    return withHoursNote(reply, now);
  }
  // カウンセリングの予約内容（注文番号・希望日時）は、配送状況の確認ではなくスタッフに回す
  const contactGiven = (() => { const p = parseOrderParts(userText); return Boolean(p.email || p.phone); })();
  if (!contactGiven && ['fallback', 'counseling', 'faq_delivery_time', 'faq_password'].includes(reply.type) &&
      isCounselingRequest(userText, counselingPending(ctx.userId, sentAt))) {
    pendingCounseling.delete(ctx.userId);
    return withHoursNote({ type: 'counseling_request', staff: true, text: COUNSELING_REQUEST_RECEIVED }, now);
  }
  if (reply.type !== 'adverse_event' && orderLookupEnabledFor(ctx)) {
    const parts = parseOrderParts(userText);
    const hasContact = Boolean(parts.email || parts.phone);
    let req = null;
    if (parts.orderNumber && hasContact) {
      req = { orderNumber: parts.orderNumber, email: parts.email, phone: parts.phone };
      takePendingOrder(ctx.userId, sentAt);
    } else if (!parts.orderNumber && hasContact) {
      const pending = takePendingOrder(ctx.userId, sentAt);
      if (pending) req = { orderNumber: pending, email: parts.email, phone: parts.phone };
      else if (reply.type === 'fallback') reply = { type: 'order_need_number', text: ORDER_NEED_NUMBER };
    } else if (parts.orderNumber && parts.explicit &&
               ['fallback', 'faq_delivery_time', 'order_trouble', 'menu_order_status'].includes(reply.type)) {
      // 注文番号だけが届いた：連絡先を聞き、番号は覚えておく
      rememberOrder(ctx.userId, parts.orderNumber, sentAt);
      const ask = ORDER_NEED_CONTACT(parts.orderNumber);
      reply = reply.type === 'order_trouble'
        ? { ...reply, text: reply.text + '\n\n' + ask }
        : { type: 'order_need_contact', text: ask };
    }
    if (req) {
      const result = await lookupOrder(req, { ...ctx, now });
      // 注文トラブルの連絡に注文番号が添えられていた場合は、状況を返したうえでスタッフ対応にも回す
      if (reply.type === 'order_trouble') {
        reply = { ...result, staff: true, text: result.text + '\n\nお問い合わせの内容は、担当スタッフより確認のうえ、順次ご連絡いたします。' };
      } else {
        reply = result;
      }
    }
  }
  return withHoursNote(reply, now);
}

function orderLookupEnabledFor(ctx) {
  return Boolean(ctx.findOrder) || orderLookupEnabled();
}

// 試験・確認用：配送状況の確認を除いた返信の文面
function buildReply(userText, now = new Date()) {
  return withHoursNote(planReply(userText), now).text;
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

// 起動確認用（Renderの無料プランのスリープを防ぐため、外部の監視サービスから定期的にアクセスさせる）。
// LINEの処理は通らず、決まった文字を返すだけ。
app.get('/health', (req, res) => {
  res.type('text/plain').send('ok');
});

app.post('/webhook', line.middleware(config), async (req, res) => {
  try {
    await Promise.all(req.body.events.map(handleEvent));
    res.sendStatus(200);
  } catch (err) {
    console.error(err);
    res.sendStatus(500);
  }
});

// Shopifyの「注文作成」Webhook（注文が入ったらオーナーのLINEへ通知する）。
// 署名を確かめるため、本文は解析せずにそのまま受け取る。
app.post('/shopify/orders', express.raw({ type: '*/*', limit: '2mb' }), async (req, res) => {
  const result = await handleShopifyOrder(req.body, req.headers, new Date());
  res.sendStatus(result.status);
});

// 署名検証エラー・JSON解析エラーを、500ではなく適切なクライアントエラーとして返す。
// （LINEの正規の送信は必ず正しい署名付きなので、ここに来るのは不正・壊れたリクエストのみ）
// Expressの既定のエラー画面はスタックトレース（サーバー内のパス）を含むため、本文は返さない。
app.use((err, req, res, next) => {
  if (err instanceof line.SignatureValidationFailed) {
    console.warn('署名検証に失敗したリクエストを拒否しました');
    res.sendStatus(401);
    return;
  }
  if (err instanceof line.JSONParseError) {
    console.warn('JSONとして読めないリクエストを拒否しました');
    res.sendStatus(400);
    return;
  }
  console.error(err);
  res.sendStatus(500);
});

// ---------------------------------------------------------------------------
// スタッフへの通知（健康被害の連絡）
// STAFF_NOTIFY_TO に、通知先のLINEグループID（Cから始まる）またはユーザーID（Uから始まる）を
// カンマ区切りで設定する。未設定なら通知しない。
// 健康に関わる内容のため、通知には本文を載せず「届いたこと」だけを知らせる。
// LINEのプッシュメッセージは、公式アカウントの月間メッセージ数に含まれる。
// ---------------------------------------------------------------------------

const STAFF_NOTIFY_TO = (process.env.STAFF_NOTIFY_TO || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

async function notifyStaff(now) {
  if (!STAFF_NOTIFY_TO.length) return;
  const text =
    `【シミクレールLINE】健康被害の可能性がある連絡が届きました（${formatJst(now)}）。\n` +
    'LINE公式アカウントマネージャーのチャットで内容を確認し、対応してください。';
  for (const to of STAFF_NOTIFY_TO) {
    try {
      await client.pushMessage({ to, messages: [{ type: 'text', text }] });
    } catch (err) {
      console.error('スタッフへの通知に失敗しました:', err.message);
    }
  }
}

// LINEの「Webhookの再送」で同じイベントが2回届いても、1回だけ処理する（イベントIDを1時間覚えておく）
const SEEN_MS = 60 * 60 * 1000;
const seenEvents = new Map();
function alreadySeen(id, nowMs) {
  if (!id) return false;
  if (seenEvents.size > 5000) {
    for (const [k, t] of seenEvents) if (nowMs - t > SEEN_MS) seenEvents.delete(k);
  }
  if (seenEvents.has(id)) return true;
  seenEvents.set(id, nowMs);
  return false;
}

async function handleEvent(event) {
  if (alreadySeen(event.webhookEventId, Date.now())) return;

  // ボットがグループに招待されたら、通知先に設定するためのグループIDを知らせる
  if (event.type === 'join' && event.source && (event.source.type === 'group' || event.source.type === 'room')) {
    const id = event.source.groupId || event.source.roomId;
    await client.replyMessage({
      replyToken: event.replyToken,
      messages: [{
        type: 'text',
        text: 'このグループに健康被害の連絡の通知を送るには、Renderの環境変数 STAFF_NOTIFY_TO に次のIDを設定してください。\n' + id,
      }],
    });
    return;
  }

  if (event.type !== 'message' || event.message.type !== 'text') {
    return;
  }
  // スタッフのグループ内の会話には反応しない（お客様との1対1のトークだけに返信する）
  if (!event.source || event.source.type !== 'user') {
    return;
  }

  // 注文通知の設定用：「通知ID確認」と送った人に、その人のユーザーIDを返す
  if (event.message.text.trim() === NOTIFY_ID_COMMAND) {
    await client.replyMessage({ replyToken: event.replyToken, messages: [{ type: 'text', text: notifyIdMessage(event.source.userId) }] });
    return;
  }

  const now = new Date();
  const reply = await respond(event.message.text, { now, userId: event.source.userId, sentAt: event.timestamp });

  // 返信には期限があるため、通知より先に返信する。silent のとき（お礼だけ・会話の途中の受付）は返信しない
  if (!reply.silent) {
    await client.replyMessage({
      replyToken: event.replyToken,
      messages: reply.messages || [{ type: 'text', text: reply.text }],
    });
  }

  if (reply.notify) {
    await notifyStaff(now);
  }
}

// ---------------------------------------------------------------------------
// 注文の通知（Shopifyで注文が入ったら、オーナーの個人LINEへ知らせる）
// ORDER_NOTIFY_TO：通知先のユーザーID（Uから始まる）またはグループID（Cから始まる）。カンマ区切りで複数可。
//   自分のユーザーIDは、公式アカウントとの1対1のトークで「通知ID確認」と送ると返ってくる。
// SHOPIFY_WEBHOOK_SECRET：Shopify管理画面「設定 → 通知 → Webhook」に表示される署名用のキー。
//   これで本当にShopifyから届いた通知かを確かめる。未設定なら通知は受け付けない。
// お客様の氏名・住所・連絡先は通知に載せない（LINEのトーク履歴に個人情報を残さないため）。
// LINEのプッシュメッセージは、公式アカウントの月間メッセージ数に含まれる（注文1件・通知先1つにつき1通）。
// ---------------------------------------------------------------------------

const NOTIFY_ID_COMMAND = '通知ID確認';
const ORDER_NOTIFY_TO = (process.env.ORDER_NOTIFY_TO || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const SHOPIFY_WEBHOOK_SECRET = (process.env.SHOPIFY_WEBHOOK_SECRET || '').trim();
const SHOPIFY_ADMIN_STORE = (process.env.SHOPIFY_SHOP || 'ehhk60-bq').trim().replace(/\.myshopify\.com$/, '');
const ORDER_NOTICE_MAX_ITEMS = 10;

function notifyIdMessage(userId) {
  return 'あなたのユーザーIDは次のとおりです。注文の通知を受け取るには、Renderの環境変数 ORDER_NOTIFY_TO にこのIDを設定してください。\n' + userId;
}

// Shopifyの署名（X-Shopify-Hmac-Sha256）を確かめる
function verifyShopifyHmac(rawBody, hmacHeader, secret) {
  if (!secret || !hmacHeader || !rawBody) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  let given;
  try { given = Buffer.from(String(hmacHeader), 'base64'); } catch (e) { return false; }
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function yen(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return String(v || '');
  return '¥' + String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

const FINANCIAL_STATUS_JA = {
  paid: '支払い済み',
  pending: '支払い待ち',
  authorized: '承認済み（売上確定前）',
  partially_paid: '一部支払い済み',
  partially_refunded: '一部返金済み',
  refunded: '返金済み',
  voided: '取り消し',
  expired: '期限切れ',
};

// 通知の文面（氏名・住所・メールアドレス・電話番号は載せない）
function buildOrderNotice(order) {
  const lines = [];
  lines.push(order.test ? '【シミクレール】テスト注文が入りました' : '【シミクレール】新しい注文が入りました');
  lines.push('注文番号：' + (order.name || ('#' + (order.order_number || ''))));
  if (order.created_at) {
    const d = new Date(order.created_at);
    if (!Number.isNaN(d.getTime())) lines.push('日時：' + formatJst(d));
  }
  lines.push('合計：' + yen(order.current_total_price || order.total_price) + '（税・送料込み）');
  const pay = FINANCIAL_STATUS_JA[order.financial_status];
  if (pay) lines.push('支払い：' + pay);
  const items = Array.isArray(order.line_items) ? order.line_items : [];
  if (items.length) {
    lines.push('商品：');
    items.slice(0, ORDER_NOTICE_MAX_ITEMS).forEach((it) => {
      const variant = it.variant_title && it.variant_title !== 'Default Title' ? `（${it.variant_title}）` : '';
      lines.push(`・${it.title || it.name || '商品'}${variant} ×${it.quantity || 1}`);
    });
    if (items.length > ORDER_NOTICE_MAX_ITEMS) lines.push(`ほか${items.length - ORDER_NOTICE_MAX_ITEMS}点`);
  }
  if (order.id) lines.push('管理画面：https://admin.shopify.com/store/' + SHOPIFY_ADMIN_STORE + '/orders/' + order.id);
  return lines.join('\n');
}

// 戻り値の status をそのままShopifyに返す（2xx 以外だとShopifyが時間をおいて送り直す）
async function handleShopifyOrder(rawBody, headers = {}, now = new Date()) {
  if (!SHOPIFY_WEBHOOK_SECRET) {
    console.warn('SHOPIFY_WEBHOOK_SECRET が未設定のため、Shopifyからの注文通知を受け付けませんでした');
    return { status: 503 };
  }
  if (!verifyShopifyHmac(rawBody, headers['x-shopify-hmac-sha256'], SHOPIFY_WEBHOOK_SECRET)) {
    console.warn('署名が一致しないShopify通知を拒否しました');
    return { status: 401 };
  }
  let order;
  try {
    order = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody));
  } catch (e) {
    return { status: 400 };
  }
  const topic = headers['x-shopify-topic'];
  if (topic && topic !== 'orders/create') return { status: 200 };
  // Shopifyは届いたか分からないとき同じ通知を送り直すので、同じ注文は1回だけ知らせる
  const key = 'shopify-order:' + (order.id || headers['x-shopify-webhook-id'] || '');
  if (alreadySeen(key, now.getTime())) return { status: 200, duplicate: true };
  if (!ORDER_NOTIFY_TO.length) return { status: 200 };
  const text = buildOrderNotice(order);
  for (const to of ORDER_NOTIFY_TO) {
    try {
      await client.pushMessage({ to, messages: [{ type: 'text', text }] });
    } catch (err) {
      console.error('注文の通知に失敗しました:', err.message);
    }
  }
  return { status: 200, notified: ORDER_NOTIFY_TO.length };
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`シミクレール LINEボット起動：ポート ${PORT}`);
});
