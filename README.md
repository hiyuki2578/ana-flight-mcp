# ana-flight-mcp

[公共交通オープンデータセンター（ODPT）](https://www.odpt.org/) が配信する[全日空のデータ](https://ckan.odpt.org/dataset/?license_id=odpt-ptodbl&_organization_limit=0&organization=ana)で、ANA の発着状況とフライト時刻表を調べる、ローカル用の MCP サーバー（stdio）。

> [!IMPORTANT]
> **非公式**のツールです。全日本空輸株式会社・公共交通オープンデータ協議会とは関係がありません。
> 利用には [ODPT 開発者サイト](https://developer.odpt.org/)でのユーザー登録とアクセストークンが必要で、データは[公共交通オープンデータ基本ライセンス](https://developer.odpt.org/terms)に従います。

## ツール

| ツール | 使う API | 内容 |
|---|---|---|
| `get_flight_status` | `odpt:FlightInformationDeparture`、`odpt:FlightInformationArrival` | 便名から今日の運航状況（定刻・予定・実際の発着時刻、状況、ターミナル、搭乗口、遅延・欠航の案内文） |
| `list_departures` | `odpt:FlightInformationDeparture` | 空港の今日の出発便を定刻順に。行き先・時刻・「平常どおりでない便だけ」で絞れる |
| `list_arrivals` | `odpt:FlightInformationArrival` | 空港の今日の到着便を定刻順に。出発地・時刻・「平常どおりでない便だけ」で絞れる |
| `search_flight_schedule` | `odpt:FlightSchedule` | 2 空港間の、指定した日のフライト時刻表。コードシェアの便名、運航会社（スターフライヤー・エア・ドゥ・ソラシドエアなど）、機材 |
| `search_airports` | `odpt:Airport`、`odpt:AirportTerminal` | 空港名・IATA コードから空港を探す |

空港は「羽田」「新千歳」「那覇空港」「HND」のように指定できる。「東京」は羽田と成田、「大阪」は伊丹と関西の両方を調べる。

画像情報（航空関連）のデータセットは ZIP の素材集で、チャットで使う場面がないので扱っていない。

## 使い方

[mise](https://mise.jdx.dev/) で .NET SDK を入れてビルドする。

```sh
mise install
mise run publish   # ./dist/ana-flight-mcp（.NET ランタイム不要の単一バイナリ）
```

### Claude Code

```sh
claude mcp add ana-flight --scope user -e ODPT_ACCESS_TOKEN=アクセストークン -- "$PWD/dist/ana-flight-mcp"
```

### Codex

```toml
[mcp_servers.ana-flight]
command = "/absolute/path/to/ana-flight-mcp"
env = { ODPT_ACCESS_TOKEN = "アクセストークン" }
```

## Cloudflare Workers 版

`worker/` に、同じ 5 つのツールを TypeScript で書いた Cloudflare Workers 版がある。リモート MCP サーバー（Streamable HTTP、`/mcp`）として動く。

- 呼び出しには `Authorization: Bearer <MCP_AUTH_TOKEN>` が必要。URL を知っている人に ODPT のトークンを使わせないため。`MCP_AUTH_TOKEN` が未設定のときは何も受け付けない。
- セッションを持たない（stateless）作りで、Durable Objects は使わない。マスタと時刻表はプロセス内（isolate のメモリ）で覚えておく。

```sh
cd worker
mise install && npm install
npx wrangler secret put ODPT_ACCESS_TOKEN   # ODPT のアクセストークン
npx wrangler secret put MCP_AUTH_TOKEN      # 合言葉（例: openssl rand -hex 32 で作る）
npm run deploy
```

ローカルで試すときは `worker/.dev.vars` に `ODPT_ACCESS_TOKEN=…` と `MCP_AUTH_TOKEN=…` を書いて `npm run dev`（`http://localhost:8787/mcp`）。`.dev.vars` は git に入れない。

Claude Code への登録:

```sh
claude mcp add ana-flight --scope user --transport http https://ana-flight-mcp.<アカウントのサブドメイン>.workers.dev/mcp --header "Authorization: Bearer 合言葉"
```

## しくみ

- ODPT API v4（`https://api.odpt.org/api/v4/odpt:<型>`）を `odpt:operator=odpt.Operator:ANA` で絞って呼ぶ。
- 1 回の応答は最大 1000 件で打ち切られる（時刻表は全体で 1000 件を超える）ので、時刻表は出発空港・到着空港・曜日（`odpt:calendar`）で絞って取る。
- 時刻表は曜日ごとのデータに有効期間（`odpt:isValidFrom`〜`odpt:isValidTo`）付きの便が並んでいるので、指定日の曜日を引いてから有効期間で絞る。
- リアルタイム情報は当日分だけで、時刻は `HH:mm` の文字列。便名は「NH + 数字 3 桁以上」（2 桁以下は 0 で埋める）なので、渡された便名をこの形にそろえる（数字だけなら NH を補う）。
- 空港・ターミナル・運行状況・事業者の名前はマスタ（`odpt:Airport` など）から引いて 1 日、時刻表は 1 時間プロセス内で覚えておく。リアルタイム情報は覚えない。
- 接続先は環境変数 `ODPT_BASE_URL` で変えられる（テストでモックサーバーに向けるため）。

スモークテスト（MCP の initialize と tools/list。ODPT API には問い合わせない）:

```sh
python3 .github/scripts/smoke_test.py dist/ana-flight-mcp
```
