// 公共交通オープンデータセンター（ODPT）の API v4 を呼ぶクライアント。C# 版の OdptClient.cs と同じことをする。
// 全日空のデータは odpt:operator=odpt.Operator:ANA で絞って取得する。

export const BASE_URL = "https://api.odpt.org/api/v4/";
export const ANA_OPERATOR = "odpt.Operator:ANA";

/** ツールの呼び出し元に、そのまま見せてよいエラー。 */
export class ToolError extends Error {}

export type Item = Record<string, unknown>;

/** 空港マスタの 1 件。code は IATA の 3 レターコード（例: HND）。 */
export interface Airport {
  code: string;
  nameJa: string;
  nameEn?: string;
  terminals: string[];
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

// マスタ（空港・ターミナル・運行状況・事業者）はめったに変わらないので 1 日、時刻表は 1 時間覚えておく。
// リアルタイムの出発・到着情報は数分ごとに変わるので覚えない。
// Worker のメモリは isolate ごとで、いつ消えてもよい前提の覚え方にする。
const MASTER_TTL_MS = 24 * 60 * 60 * 1000;
const SCHEDULE_TTL_MS = 60 * 60 * 1000;
const cache = new Map<string, { expires: number; value: Promise<Item[]> }>();

export class OdptClient {
  constructor(private readonly token: string | undefined, private readonly baseUrl = BASE_URL) {}

  // ---- リアルタイム情報 ----

  /** 当日のリアルタイム出発情報。filters は odpt:departureAirport などの絞り込み。 */
  departures(filters: [string, string][]): Promise<Item[]> {
    return this.get("odpt:FlightInformationDeparture", [["odpt:operator", ANA_OPERATOR], ...filters]);
  }

  /** 当日のリアルタイム到着情報。filters は odpt:arrivalAirport などの絞り込み。 */
  arrivals(filters: [string, string][]): Promise<Item[]> {
    return this.get("odpt:FlightInformationArrival", [["odpt:operator", ANA_OPERATOR], ...filters]);
  }

  // ---- 時刻表 ----

  /** 出発空港・到着空港・曜日のフライト時刻表。1 回の応答は最大 1000 件で打ち切られるので、必ず空港と曜日で絞る。 */
  schedule(originCode: string, destinationCode: string, dayOfWeek: number): Promise<Item[]> {
    const day = DAY_NAMES[dayOfWeek];
    return this.cached(`schedule:${originCode}:${destinationCode}:${day}`, SCHEDULE_TTL_MS, () =>
      this.get("odpt:FlightSchedule", [
        ["odpt:operator", ANA_OPERATOR],
        ["odpt:originAirport", `odpt.Airport:${originCode}`],
        ["odpt:destinationAirport", `odpt.Airport:${destinationCode}`],
        ["odpt:calendar", `odpt.Calendar:${day}`],
      ]),
    );
  }

  // ---- マスタ ----

  async airports(): Promise<Airport[]> {
    const items = await this.cached("airport", MASTER_TTL_MS, () => this.get("odpt:Airport", []));
    return items
      .map((a) => ({
        code: code(str(a, "owl:sameAs")) ?? "",
        nameJa: lang(a, "odpt:airportTitle", "ja") ?? str(a, "dc:title") ?? "",
        nameEn: lang(a, "odpt:airportTitle", "en"),
        terminals: strs(a, "odpt:airportTerminal"),
      }))
      .filter((a) => a.code.length > 0);
  }

  /** odpt.AirportTerminal:HND.Terminal2 → 第２ターミナル のような日本語名。 */
  terminalTitles(): Promise<Map<string, string>> {
    return this.titles("odpt:AirportTerminal", "odpt:airportTerminalTitle");
  }

  /** odpt.FlightStatus:Delayed → 遅延 のような日本語名。 */
  flightStatusTitles(): Promise<Map<string, string>> {
    return this.titles("odpt:FlightStatus", "odpt:flightStatusTitle");
  }

  /** odpt.Operator:ADO → エア・ドゥ のような日本語名（時刻表の運航会社に使う）。 */
  operatorTitles(): Promise<Map<string, string>> {
    return this.titles("odpt:Operator", "odpt:operatorTitle");
  }

  private async titles(type: string, titleProperty: string): Promise<Map<string, string>> {
    const items = await this.cached(type, MASTER_TTL_MS, () => this.get(type, []));
    const titles = new Map<string, string>();
    for (const item of items) {
      const id = str(item, "owl:sameAs");
      const title = lang(item, titleProperty, "ja") ?? str(item, "dc:title");
      if (id && title) titles.set(id, title);
    }
    return titles;
  }

  private cached(key: string, ttl: number, factory: () => Promise<Item[]>): Promise<Item[]> {
    const now = Date.now();
    const hit = cache.get(key);
    if (hit && hit.expires > now) return hit.value;
    const value = factory();
    cache.set(key, { expires: now + ttl, value });
    // 失敗した結果は覚えない
    value.catch(() => cache.get(key)?.value === value && cache.delete(key));
    return value;
  }

  // ---- 共通 ----

  private async get(type: string, filters: [string, string][]): Promise<Item[]> {
    if (!this.token?.trim())
      throw new ToolError(
        "ODPT のアクセストークンが設定されていません。https://developer.odpt.org/ で発行したトークンを、Worker のシークレット ODPT_ACCESS_TOKEN に入れてください。",
      );

    // 「odpt:Airport」のままだと odpt: がスキームと解釈されるので、./ を付けて相対パスにする
    const url = new URL(`./${type}`, this.baseUrl);
    for (const [k, v] of filters) url.searchParams.append(k, v);
    url.searchParams.append("acl:consumerKey", this.token.trim());
    // URLSearchParams は名前のコロンも %3A にして送る（acl%3AconsumerKey）。ODPT はどちらでも受け付ける

    const response = await fetch(url, { headers: { Accept: "application/json" } });
    const body = await response.text();
    // エラーのときは本文が JSON ではなく「Invalid acl:consumerKey.」のような文になる
    if (!response.ok) {
      const detail = body.slice(0, 200).trim();
      if (response.status === 401 || response.status === 403)
        throw new ToolError(
          `ODPT API がアクセストークンを受け付けませんでした（HTTP ${response.status}: ${detail}）。シークレット ODPT_ACCESS_TOKEN を確認してください。`,
        );
      if (response.status === 429) throw new ToolError("ODPT API の呼び出し回数の上限に達しました。しばらく待ってから試してください。");
      throw new ToolError(`ODPT API がエラーを返しました（HTTP ${response.status}: ${detail}）。`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new ToolError("ODPT API の応答を読めませんでした。");
    }
    if (!Array.isArray(parsed)) throw new ToolError("ODPT API の応答を読めませんでした。");
    return parsed as Item[];
  }
}

// ---- ODPT の JSON-LD を読む補助関数。項目はないことが多いので、ないときは undefined や空を返す ----

export function str(e: unknown, name: string): string | undefined {
  const v = (e as Item | undefined)?.[name];
  return typeof v === "string" ? v : undefined;
}

export function int(e: unknown, name: string): number | undefined {
  const v = (e as Item | undefined)?.[name];
  return typeof v === "number" ? v : undefined;
}

/** 文字列 1 つでも配列でも、文字列の並びとして読む。 */
export function strs(e: unknown, name: string): string[] {
  const v = (e as Item | undefined)?.[name];
  if (typeof v === "string") return [v];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** {"ja": "...", "en": "..."} の多言語の値から 1 つの言語を取り出す。 */
export function lang(e: unknown, name: string, language: string): string | undefined {
  const v = (e as Item | undefined)?.[name];
  return v && typeof v === "object" && !Array.isArray(v) ? str(v, language) : undefined;
}

export function items(e: unknown, name: string): Item[] {
  const v = (e as Item | undefined)?.[name];
  return Array.isArray(v) ? (v as Item[]) : [];
}

/** odpt.Airport:HND → HND のように、コロンより後ろの識別子を取り出す。 */
export function code(id: string | undefined): string | undefined {
  return id === undefined ? undefined : id.slice(id.indexOf(":") + 1);
}
