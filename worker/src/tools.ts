// 全日空（ANA）の発着状況・フライト時刻表・空港を調べるツール。C# 版の FlightTools.cs と同じことをする。

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type Airport, type Item, OdptClient, ToolError, code, int, items, lang, str, strs } from "./odpt.js";

// 空港マスタの名前に含まれない、よく使う呼び方
const AIRPORT_ALIASES: Record<string, string[]> = {
  東京: ["HND", "NRT"],
  tokyo: ["HND", "NRT"],
  沖縄: ["OKA"],
  関空: ["KIX"],
  セントレア: ["NGO"],
};

const AIRPORT_HINT = "空港名（例: 羽田、新千歳、那覇）か IATA コード（例: HND）";
const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: true };

export function registerTools(server: McpServer, client: OdptClient): void {
  server.registerTool(
    "search_airports",
    {
      description: `空港名または IATA コードから空港を探す。ほかのツールの空港の指定に迷ったときに使う。
返した code（例: HND）は、ほかのツールの airport / from / to にそのまま使える。`,
      inputSchema: { query: z.string().describe("空港名の一部か IATA コード（例: 千歳、大阪、Honolulu、OKA）") },
      annotations: READ_ONLY,
    },
    (args) => run(() => searchAirports(client, args.query)),
  );

  server.registerTool(
    "get_flight_status",
    {
      description: `ANA の便名から、今日の運航状況（定刻・予定・実際の出発/到着時刻、遅延・欠航、ターミナル、搭乗口、案内文）を調べる。
「乗る便は遅れてる？」「何番ゲートから出る？」のようなときに使う。
今日の便だけが対象。ANA の便名（NH）で調べるので、スターフライヤーなどの運航便は NH で始まる ANA 側の便名で指定する。`,
      inputSchema: { flight_number: z.string().describe("便名（NH と数字。数字だけなら NH を補い、数字は 3 桁にそろえる）") },
      annotations: READ_ONLY,
    },
    (args) => run(() => getFlightStatus(client, args.flight_number)),
  );

  const boardSchema = (other: "destination" | "origin") => ({
    airport: z.string().describe(`${other === "destination" ? "出発" : "到着"}する${AIRPORT_HINT}。「東京」なら羽田と成田の両方`),
    [other]: z.string().optional().describe(other === "destination" ? "行き先の空港で絞る（任意）" : "出発地の空港で絞る（任意）"),
    from_time: z.string().optional().describe("この時刻（HH:mm、定刻）以降の便。省略時は今から 30 分前以降"),
    to_time: z.string().optional().describe("この時刻（HH:mm、定刻）までの便（任意）"),
    irregular_only: z.boolean().optional().describe("欠航・遅延など、平常どおりでない便だけにする"),
    limit: z.number().int().optional().describe("返す件数 (1〜100)。既定 30"),
  });

  server.registerTool(
    "list_departures",
    {
      description: `空港の今日の ANA 出発便を、空港の出発案内板のように定刻順で一覧する。予定・実際の出発時刻、状況（搭乗中・遅延・欠航など）、ターミナル、搭乗口が分かる。
「羽田から札幌行きの次の便は？」「伊丹の出発で欠航は出てる？」のようなときに使う。`,
      inputSchema: boardSchema("destination"),
      annotations: READ_ONLY,
    },
    (args) =>
      run(() =>
        listBoard(client, true, args.airport, args.destination as string | undefined, args.from_time, args.to_time, args.irregular_only ?? false, args.limit ?? 30),
      ),
  );

  server.registerTool(
    "list_arrivals",
    {
      description: `空港の今日の ANA 到着便を、空港の到着案内板のように定刻順で一覧する。予定・実際の到着時刻、状況、ターミナル、到着口が分かる。
「那覇に着く便で遅れているのは？」「福岡からの便は何時に羽田に着く？」のようなときに使う。`,
      inputSchema: boardSchema("origin"),
      annotations: READ_ONLY,
    },
    (args) =>
      run(() =>
        listBoard(client, false, args.airport, args.origin as string | undefined, args.from_time, args.to_time, args.irregular_only ?? false, args.limit ?? 30),
      ),
  );

  server.registerTool(
    "search_flight_schedule",
    {
      description: `2 つの空港の間の ANA グループのフライト時刻表を、指定した日の分だけ出発時刻順に返す。便名（コードシェアの便名を含む）、運航会社、出発・到着時刻、機材が分かる。
「来週金曜の羽田→福岡の最終便は？」「伊丹から那覇へ朝に出る便」のようなときに使う。今日の遅れや欠航は list_departures / get_flight_status で調べる。
ANA 便名で販売するスターフライヤー・エア・ドゥ・ソラシドエアなどの運航便も含む。`,
      inputSchema: {
        from: z.string().describe(`出発する${AIRPORT_HINT}。「東京」なら羽田と成田の両方`),
        to: z.string().describe(`到着する${AIRPORT_HINT}`),
        date: z.string().optional().describe("搭乗日（yyyy-MM-dd）。省略時は今日"),
        from_time: z.string().optional().describe("この時刻（HH:mm）以降に出発する便（任意）"),
        to_time: z.string().optional().describe("この時刻（HH:mm）までに出発する便（任意）"),
      },
      annotations: READ_ONLY,
    },
    (args) => run(() => searchFlightSchedule(client, args.from, args.to, args.date, args.from_time, args.to_time)),
  );
}

/** 結果を JSON の文字列で返す。ToolError は呼び出し元に見せるエラーにし、それ以外は中身を伏せる。 */
async function run(f: () => Promise<unknown>) {
  try {
    // 値のない項目は C# 版と同じく出さない
    const text = JSON.stringify(await f(), (_, v) => (v === null || v === undefined ? undefined : v));
    return { content: [{ type: "text" as const, text }] };
  } catch (e) {
    if (!(e instanceof ToolError)) console.error(e);
    const message = e instanceof ToolError ? e.message : "ツールの実行中にエラーが起きました。";
    return { content: [{ type: "text" as const, text: message }], isError: true };
  }
}

// ---- ツールの本体 ----

async function searchAirports(client: OdptClient, query: string) {
  if (!query.trim()) throw new ToolError("query に空港名か IATA コードを指定してください。");
  const [airports, terminals] = await Promise.all([client.airports(), client.terminalTitles()]);
  const matches = matchAirports(airports, query);
  return {
    airports: matches.slice(0, 20).map((a) => ({
      code: a.code,
      name: a.nameJa,
      name_en: a.nameEn,
      terminals: a.terminals.length > 0 ? a.terminals.map((t) => terminals.get(t) ?? code(t)) : undefined,
    })),
    note: matches.length === 0 ? "見つかりませんでした。別の呼び方（都市名、英語名、IATA コード）で試してください。" : undefined,
  };
}

async function getFlightStatus(client: OdptClient, flightNumber: string) {
  const number = normalizeFlightNumber(flightNumber);
  const filter: [string, string][] = [["odpt:flightNumber", number]];
  const [departures, arrivals, names] = await Promise.all([client.departures(filter), client.arrivals(filter), loadNames(client)]);

  // 出発情報と到着情報を、出発空港・到着空港の組で 1 区間にまとめる
  const legs = new Map<string, { from?: string; to?: string; dep?: Item; arr?: Item }>();
  const leg = (from?: string, to?: string) => {
    const key = `${from}>${to}`;
    if (!legs.has(key)) legs.set(key, { from, to });
    return legs.get(key)!;
  };
  for (const d of departures) leg(str(d, "odpt:departureAirport"), str(d, "odpt:destinationAirport")).dep = d;
  for (const a of arrivals) leg(str(a, "odpt:originAirport"), str(a, "odpt:arrivalAirport")).arr = a;

  const result = [...legs.values()].map(({ from, to, dep, arr }) => ({
    from: names.airport(from),
    to: names.airport(to),
    aircraft_type: str(dep ?? arr, "odpt:aircraftType"),
    departure: dep && {
      scheduled: str(dep, "odpt:scheduledDepartureTime"),
      estimated: str(dep, "odpt:estimatedDepartureTime"),
      actual: str(dep, "odpt:actualDepartureTime"),
      status: names.status(str(dep, "odpt:flightStatus")),
      terminal: names.terminal(str(dep, "odpt:departureAirportTerminal")),
      gate: str(dep, "odpt:departureGate"),
      notice: notice(dep),
    },
    arrival: arr && {
      scheduled: str(arr, "odpt:scheduledArrivalTime"),
      estimated: str(arr, "odpt:estimatedArrivalTime"),
      actual: str(arr, "odpt:actualArrivalTime"),
      status: names.status(str(arr, "odpt:flightStatus")),
      terminal: names.terminal(str(arr, "odpt:arrivalAirportTerminal")),
      gate: str(arr, "odpt:arrivalGate"),
      notice: notice(arr),
    },
  }));
  result.sort((x, y) => compare(x.departure?.scheduled ?? x.arrival?.scheduled, y.departure?.scheduled ?? y.arrival?.scheduled));

  return {
    flight_number: number,
    legs: result,
    updated_at: updatedAt([...departures, ...arrivals]),
    note:
      legs.size === 0
        ? `${number} は今日の ANA の運航情報にありません。便名を確かめるか、明日以降の便なら search_flight_schedule で時刻を調べてください。`
        : undefined,
  };
}

async function listBoard(
  client: OdptClient,
  departure: boolean,
  airport: string,
  other: string | undefined,
  fromTime: string | undefined,
  toTime: string | undefined,
  irregularOnly: boolean,
  limit: number,
) {
  if (limit < 1 || limit > 100) throw new ToolError("limit は 1〜100 で指定してください。");
  const now = nowJst();
  // 0 時台の既定の開始時刻は、30 分前が前日になるので当日の始まりからにする
  const start = fromTime === undefined ? (now.getUTCHours() === 0 ? undefined : hhmm(new Date(now.getTime() - 30 * 60 * 1000))) : parseTime(fromTime, "from_time");
  const end = parseTime(toTime, "to_time");

  const airports = await client.airports();
  const here = resolveAirports(airports, airport, "airport");
  const others = other === undefined ? undefined : new Set(resolveAirports(airports, other, departure ? "destination" : "origin").map((a) => `odpt.Airport:${a.code}`));

  const [hereProperty, otherProperty, prefix] = departure
    ? ["odpt:departureAirport", "odpt:destinationAirport", "Departure"]
    : ["odpt:arrivalAirport", "odpt:originAirport", "Arrival"];
  const [results, names] = await Promise.all([
    Promise.all(
      here.map((a) => {
        const filter: [string, string][] = [[hereProperty, `odpt.Airport:${a.code}`]];
        return departure ? client.departures(filter) : client.arrivals(filter);
      }),
    ),
    loadNames(client),
  ]);
  const all = results.flat();

  const flights = all
    .filter((f) => others === undefined || others.has(str(f, otherProperty) ?? ""))
    .filter((f) => inWindow(str(f, `odpt:scheduled${prefix}Time`), start, end))
    .filter((f) => !irregularOnly || isIrregular(f, prefix))
    .sort((x, y) => compare(str(x, `odpt:scheduled${prefix}Time`), str(y, `odpt:scheduled${prefix}Time`)));

  const both = here.length > 1;
  return {
    airport: here.map((a) => `${a.nameJa} (${a.code})`).join("・"),
    flights: flights.slice(0, limit).map((f) => ({
      flight_number: strs(f, "odpt:flightNumber").join("/"),
      from: both || !departure ? names.airport(str(f, departure ? hereProperty : otherProperty)) : undefined,
      to: both || departure ? names.airport(str(f, departure ? otherProperty : hereProperty)) : undefined,
      scheduled: str(f, `odpt:scheduled${prefix}Time`),
      estimated: str(f, `odpt:estimated${prefix}Time`),
      actual: str(f, `odpt:actual${prefix}Time`),
      status: names.status(str(f, "odpt:flightStatus")),
      terminal: names.terminal(str(f, departure ? "odpt:departureAirportTerminal" : "odpt:arrivalAirportTerminal")),
      gate: str(f, departure ? "odpt:departureGate" : "odpt:arrivalGate"),
      aircraft_type: str(f, "odpt:aircraftType"),
      notice: notice(f),
    })),
    total: flights.length,
    updated_at: updatedAt(all),
    note:
      flights.length > limit
        ? `${flights.length} 便のうち先頭 ${limit} 便です。from_time をずらすか limit を増やしてください。`
        : flights.length === 0
          ? "条件に合う今日の ANA の便はありません。時刻の範囲を広げるか、明日以降なら search_flight_schedule を使ってください。"
          : undefined,
  };
}

async function searchFlightSchedule(
  client: OdptClient,
  from: string,
  to: string,
  date: string | undefined,
  fromTime: string | undefined,
  toTime: string | undefined,
) {
  const day = date === undefined ? todayJst() : parseDate(date.trim());
  if (day === undefined) throw new ToolError("date は yyyy-MM-dd の形で指定してください（例: 2026-11-03）。");
  const start = parseTime(fromTime, "from_time");
  const end = parseTime(toTime, "to_time");

  const airports = await client.airports();
  const origins = resolveAirports(airports, from, "from");
  const destinations = resolveAirports(airports, to, "to");
  const pairs = origins.flatMap((o) => destinations.filter((t) => t.code !== o.code).map((t) => [o, t] as const));
  if (pairs.length === 0) throw new ToolError("from と to に同じ空港が指定されています。");

  const dayOfWeek = new Date(`${day}T00:00:00Z`).getUTCDay();
  const [schedules, names] = await Promise.all([Promise.all(pairs.map(([o, t]) => client.schedule(o.code, t.code, dayOfWeek))), loadNames(client)]);

  let lastValid: string | undefined;
  const flights = pairs
    .flatMap(([o, t], i) => schedules[i].flatMap((s) => items(s, "odpt:flightScheduleObject")).map((f) => ({ o, t, f })))
    .filter(({ f }) => {
      const validFrom = str(f, "odpt:isValidFrom")?.slice(0, 10);
      const validTo = str(f, "odpt:isValidTo")?.slice(0, 10);
      if (validTo && (lastValid === undefined || validTo > lastValid)) lastValid = validTo;
      return (validFrom === undefined || validFrom <= day) && (validTo === undefined || day <= validTo);
    })
    .map(({ o, t, f }) => {
      const originOffset = int(f, "odpt:originDayDifference") ?? 0;
      const destinationOffset = int(f, "odpt:destinationDayDifference");
      const departure = str(f, "odpt:originTime");
      return {
        originOffset,
        departure: departure ?? "",
        flight: {
          flight_numbers: strs(f, "odpt:flightNumber"),
          operated_by: names.operator(str(f, "odpt:airline")),
          from: `${o.nameJa} (${o.code})`,
          to: `${t.nameJa} (${t.code})`,
          departure,
          departure_day_offset: originOffset === 0 ? undefined : originOffset,
          arrival: str(f, "odpt:destinationTime"),
          arrival_day_offset: destinationOffset !== undefined && destinationOffset !== originOffset ? destinationOffset - originOffset : undefined,
          aircraft_type: str(f, "odpt:aircraftType"),
        },
      };
    })
    .filter((x) => x.originOffset > 0 || inWindow(x.departure, start, end))
    .sort((x, y) => x.originOffset - y.originOffset || compare(x.departure, y.departure))
    .map((x) => x.flight);

  return {
    date: `${day} (${"日月火水木金土"[dayOfWeek]})`,
    flights,
    note:
      flights.length > 0
        ? "arrival_day_offset が 1 なら出発日の翌日に到着する。時刻はすべて現地時刻。"
        : lastValid !== undefined && day > lastValid
          ? `時刻表のデータは ${lastValid} までです。それより先の日の便はまだ載っていません。`
          : "この区間・日付の ANA グループの便は見つかりませんでした（直行便がない区間かもしれません）。",
  };
}

// ---- 共通 ----

/** 欠航・遅延・案内文つきなど、平常どおりでない便。 */
function isIrregular(f: Item, prefix: string): boolean {
  const status = code(str(f, "odpt:flightStatus"));
  if (
    status !== undefined &&
    ["Cancelled", "Delayed", "Diverted", "DestinationChanged", "Indefinite", "WeatherCheck", "BadWeather", "PostponedTomorrow", "LateArrival", "NewTime"].includes(status)
  )
    return true;
  if (lang(f, "odpt:flightInformationSummary", "ja") !== undefined) return true;
  const scheduled = str(f, `odpt:scheduled${prefix}Time`);
  const latest = str(f, `odpt:actual${prefix}Time`) ?? str(f, `odpt:estimated${prefix}Time`);
  return scheduled !== undefined && latest !== undefined && latest > scheduled;
}

function notice(f: Item): string | undefined {
  const summary = lang(f, "odpt:flightInformationSummary", "ja");
  const text = lang(f, "odpt:flightInformationText", "ja");
  if (summary && text) return `${summary}: ${text}`;
  return summary ?? text;
}

function updatedAt(results: Item[]): string | undefined {
  return results
    .map((f) => str(f, "dc:date"))
    .filter((d): d is string => d !== undefined)
    .sort()
    .at(-1);
}

function compare(a: string | undefined, b: string | undefined): number {
  return (a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0;
}

function inWindow(time: string | undefined, start: string | undefined, end: string | undefined): boolean {
  return time === undefined || ((start === undefined || time >= start) && (end === undefined || time <= end));
}

function parseTime(value: string | undefined, name: string): string | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new ToolError(`${name} は HH:mm の形で指定してください（例: 18:30）。`);
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

function parseDate(value: string): string | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : undefined;
}

/** 日本時間の現在時刻（UTC のメソッドで日本時間の値が読めるようにずらした Date）。Worker は UTC で動く。 */
function nowJst(): Date {
  return new Date(Date.now() + 9 * 60 * 60 * 1000);
}

function todayJst(): string {
  return nowJst().toISOString().slice(0, 10);
}

function hhmm(d: Date): string {
  return d.toISOString().slice(11, 16);
}

/**
 * 便名を ODPT の書式（航空会社コード + 数字 3 桁以上）にそろえる。小文字や空白、数字の前の余分な 0 を受け付け、
 * 数字だけなら NH を補い、2 桁以下の数字は 0 で 3 桁に埋める。
 */
export function normalizeFlightNumber(value: string): string {
  // 航空会社コードは英字を 1 文字以上含む 2 文字（NH、7G など）。数字だけの 4 桁の便名を、先頭 2 桁の航空会社コードと残り 2 桁の数字に分けて読まないようにする
  const m = /^([A-Z]{2}|[A-Z]\d|\d[A-Z])?(\d{1,4})$/.exec(value.replace(/[ 　]/g, "").toUpperCase());
  if (!m) throw new ToolError("flight_number は「NH と数字」か数字だけの便名で指定してください。");
  return `${m[1] ?? "NH"}${String(Number(m[2])).padStart(3, "0")}`;
}

function matchAirports(airports: Airport[], query: string): Airport[] {
  const q = query.trim().replace(/（/g, "(").replace(/）/g, ")");
  const alias = AIRPORT_ALIASES[q] ?? AIRPORT_ALIASES[q.toLowerCase()];
  if (alias) return airports.filter((a) => alias.includes(a.code));
  const byCode = airports.filter((a) => a.code.toLowerCase() === q.toLowerCase());
  if (byCode.length > 0) return byCode;

  // 「羽田空港」「関西国際空港」のような呼び方も受け付ける
  const name = q.endsWith("国際空港") ? q.slice(0, -4) : q.endsWith("空港") ? q.slice(0, -2) : q;
  if (!name) return [];
  const lower = name.toLowerCase();
  const hits = airports.filter((a) => a.nameJa.toLowerCase().includes(lower) || (a.nameEn?.toLowerCase().includes(lower) ?? false));
  // 名前がちょうど一致する空港（例: 「出雲」）や、かっこの中が一致する空港（例: 「羽田」→ 東京(羽田)）があればそれだけにする
  const exact = hits.filter((a) => a.nameJa === name || a.nameJa.endsWith(`(${name})`) || a.nameEn?.toLowerCase() === lower);
  return exact.length > 0 ? exact : hits;
}

function resolveAirports(airports: Airport[], query: string, name: string): Airport[] {
  if (!query.trim()) throw new ToolError(`${name} に${AIRPORT_HINT}を指定してください。`);
  const matches = matchAirports(airports, query);
  if (matches.length === 0) throw new ToolError(`${name} の「${query}」に当たる空港が見つかりません。search_airports で探してください。`);
  if (matches.length > 3)
    throw new ToolError(
      `${name} の「${query}」に当たる空港が多すぎます: ${matches
        .slice(0, 10)
        .map((a) => `${a.nameJa} (${a.code})`)
        .join("、")}。IATA コードで指定してください。`,
    );
  return matches;
}

/** ODPT の識別子（odpt.Airport:HND など）を日本語名に直す。マスタにないときは識別子の後ろ半分を返す。 */
async function loadNames(client: OdptClient) {
  const [airports, terminals, statuses, operators] = await Promise.all([
    client.airports(),
    client.terminalTitles(),
    client.flightStatusTitles(),
    client.operatorTitles(),
  ]);
  const airportNames = new Map(airports.map((a) => [`odpt.Airport:${a.code}`, a.nameJa]));
  const title = (titles: Map<string, string>) => (id: string | undefined) => (id === undefined ? undefined : (titles.get(id) ?? code(id)));
  return {
    airport: (id: string | undefined) => {
      if (id === undefined) return undefined;
      const n = airportNames.get(id);
      return n ? `${n} (${code(id)})` : code(id);
    },
    terminal: title(terminals),
    status: title(statuses),
    operator: title(operators),
  };
}
