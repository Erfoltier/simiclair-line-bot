# リッチメニュー画像の作り方（石のテンプレート）

- `../blank/stone-blank-<テーマ>.jpg`：文字・アイコンなしの石だけの画像（2500×1686、LINEの「大・6分割」用）。8テーマ：
  default 華やか／blush ピンクベージュ／calm 爽やか／seiji 青白磁とリネン／hakuji ホワイト／solemn 厳か／luxe ゴールド／natural シェル
  （シミクレール用の完成画像から文字を消して作ったもの。きらめきのあるテーマは、元の文字の位置を拡大するとわずかに質感が薄い）
- `colors.json`：テーマごとの文字色・アイコン色（グラデーションの2色）・暗いテーマかどうか
- `render-ishida.js`：いしだ美容皮膚科のメニューを描く例。`ITEMS` の [アイコン, 文字, 中心x, アイコンの中心y, 文字の中心y] を変えると別のメニューになる

## 作り直す手順

```
cd richmenu/tools
node render-ishida.js          # ../ishida/ishida-<テーマ>.png ができる（フォントは Google Fonts の Shippori Mincho）
```

PNG は大きいので、LINE に上げる前に 1MB 未満の JPEG にする（例：Python の Pillow で quality を下げながら保存）。
文字は 90px・字間 .17em・行間 1.42 で6つともそろえ、石に収まるか一覧で確認する。
