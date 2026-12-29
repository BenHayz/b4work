// ---------------------------------------------------------------------------
// RFC 5545 Content-Line Parser & Timezone Resolution (IANA, Windows, Outlook, VTIMEZONE)
// ---------------------------------------------------------------------------

export interface ParsedIcsContentLine {
  name: string;
  params: ReadonlyMap<string, string>;
  value: string;
}

/**
 * Quote-aware RFC 5545 §3.2 content-line parser.
 * Splits on the first unquoted `:` and unquoted `;` so quoted parameters such as
 * `TZID="(UTC-05:00) Eastern Time (US & Canada)"` and `ALTREP="https://example.com/a;b"`
 * are never split prematurely.
 */
export function parseIcsContentLine(line: string): ParsedIcsContentLine | null {
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ":" && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx === -1) return null;

  const rawPropPart = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);

  const segments: string[] = [];
  let segStart = 0;
  inQuotes = false;
  for (let i = 0; i < rawPropPart.length; i += 1) {
    const ch = rawPropPart[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ";" && !inQuotes) {
      segments.push(rawPropPart.slice(segStart, i));
      segStart = i + 1;
    }
  }
  segments.push(rawPropPart.slice(segStart));

  const name = (segments[0] ?? "").trim().toUpperCase();
  if (!name) return null;

  const params = new Map<string, string>();
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i];
    if (!seg) continue;
    const eq = seg.indexOf("=");
    if (eq === -1) continue;
    const paramName = seg.slice(0, eq).trim().toUpperCase();
    if (!paramName) continue;
    const rawParamVal = seg.slice(eq + 1).trim();
    const paramVal = unquoteIcsParamValue(rawParamVal);
    if (!params.has(paramName)) {
      params.set(paramName, paramVal);
    }
  }

  return { name, params, value };
}

function unquoteIcsParamValue(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    const inner = raw.slice(1, -1);
    if (!inner.includes('"')) {
      return inner.trim();
    }
  }
  return raw;
}

export interface WallClockTuple {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface ParsedVtimezoneObservance {
  kind: "STANDARD" | "DAYLIGHT";
  dtstart: WallClockTuple | null;
  tzoffsetFromMs: number;
  tzoffsetToMs: number;
  rrule: string | null;
  rdates: WallClockTuple[];
}

export interface ParsedVtimezone {
  tzid: string;
  observances: ParsedVtimezoneObservance[];
}

export type ResolvedIcsTimezone =
  | { kind: "iana"; timeZone: string }
  | { kind: "vtimezone"; vtimezone: ParsedVtimezone }
  | { kind: "fixed_offset"; offsetMs: number };

/**
 * CLDR Windows timezone IDs (plus common Exchange/daylight variants) mapped to canonical IANA zones.
 * Keys are stored lowercase for O(1) case-insensitive lookup.
 */
const WINDOWS_TZ_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ["Dateline Standard Time", "Etc/GMT+12"],
  ["UTC-11", "Etc/GMT+11"],
  ["Aleutian Standard Time", "America/Adak"],
  ["Hawaiian Standard Time", "Pacific/Honolulu"],
  ["Marquesas Standard Time", "Pacific/Marquesas"],
  ["Alaskan Standard Time", "America/Anchorage"],
  ["UTC-09", "Etc/GMT+9"],
  ["Pacific Standard Time (Mexico)", "America/Tijuana"],
  ["UTC-08", "Etc/GMT+8"],
  ["Pacific Standard Time", "America/Los_Angeles"],
  ["Pacific Daylight Time", "America/Los_Angeles"],
  ["US Mountain Standard Time", "America/Phoenix"],
  ["Mountain Standard Time (Mexico)", "America/Mazatlan"],
  ["Mountain Standard Time", "America/Denver"],
  ["Mountain Daylight Time", "America/Denver"],
  ["Yukon Standard Time", "America/Whitehorse"],
  ["Central America Standard Time", "America/Guatemala"],
  ["Central Standard Time", "America/Chicago"],
  ["Central Daylight Time", "America/Chicago"],
  ["Easter Island Standard Time", "Pacific/Easter"],
  ["Central Standard Time (Mexico)", "America/Mexico_City"],
  ["Canada Central Standard Time", "America/Regina"],
  ["SA Pacific Standard Time", "America/Bogota"],
  ["Eastern Standard Time (Mexico)", "America/Cancun"],
  ["Eastern Standard Time", "America/New_York"],
  ["Eastern Daylight Time", "America/New_York"],
  ["Haiti Standard Time", "America/Port-au-Prince"],
  ["Cuba Standard Time", "America/Havana"],
  ["US Eastern Standard Time", "America/Indianapolis"],
  ["Turks And Caicos Standard Time", "America/Grand_Turk"],
  ["Paraguay Standard Time", "America/Asuncion"],
  ["Atlantic Standard Time", "America/Halifax"],
  ["Atlantic Daylight Time", "America/Halifax"],
  ["Venezuela Standard Time", "America/Caracas"],
  ["Central Brazilian Standard Time", "America/Cuiaba"],
  ["SA Western Standard Time", "America/La_Paz"],
  ["Pacific SA Standard Time", "America/Santiago"],
  ["Newfoundland Standard Time", "America/St_Johns"],
  ["Tocantins Standard Time", "America/Araguaina"],
  ["E. South America Standard Time", "America/Sao_Paulo"],
  ["SA Eastern Standard Time", "America/Cayenne"],
  ["Argentina Standard Time", "America/Buenos_Aires"],
  ["Greenland Standard Time", "America/Godthab"],
  ["Montevideo Standard Time", "America/Montevideo"],
  ["Magallanes Standard Time", "America/Punta_Arenas"],
  ["Saint Pierre Standard Time", "America/Miquelon"],
  ["Bahia Standard Time", "America/Bahia"],
  ["UTC-02", "Etc/GMT+2"],
  ["Mid-Atlantic Standard Time", "Etc/GMT+2"],
  ["Azores Standard Time", "Atlantic/Azores"],
  ["Cape Verde Standard Time", "Atlantic/Cape_Verde"],
  ["UTC", "Etc/UTC"],
  ["Coordinated Universal Time", "Etc/UTC"],
  ["tzone://Microsoft/Utc", "Etc/UTC"],
  ["GMT Standard Time", "Europe/London"],
  ["Greenwich Mean Time", "Europe/London"],
  ["British Summer Time", "Europe/London"],
  ["Greenwich Standard Time", "Atlantic/Reykjavik"],
  ["Sao Tome Standard Time", "Africa/Sao_Tome"],
  ["Morocco Standard Time", "Africa/Casablanca"],
  ["W. Europe Standard Time", "Europe/Berlin"],
  ["Central Europe Standard Time", "Europe/Budapest"],
  ["Romance Standard Time", "Europe/Paris"],
  ["Central European Standard Time", "Europe/Warsaw"],
  ["Central European Time", "Europe/Berlin"],
  ["W. Central Africa Standard Time", "Africa/Lagos"],
  ["Jordan Standard Time", "Asia/Amman"],
  ["GTB Standard Time", "Europe/Bucharest"],
  ["Middle East Standard Time", "Asia/Beirut"],
  ["Egypt Standard Time", "Africa/Cairo"],
  ["E. Europe Standard Time", "Europe/Chisinau"],
  ["Syria Standard Time", "Asia/Damascus"],
  ["West Bank Standard Time", "Asia/Hebron"],
  ["South Africa Standard Time", "Africa/Johannesburg"],
  ["FLE Standard Time", "Europe/Kyiv"],
  ["Israel Standard Time", "Asia/Jerusalem"],
  ["South Sudan Standard Time", "Africa/Juba"],
  ["Kaliningrad Standard Time", "Europe/Kaliningrad"],
  ["Sudan Standard Time", "Africa/Khartoum"],
  ["Libya Standard Time", "Africa/Tripoli"],
  ["Namibia Standard Time", "Africa/Windhoek"],
  ["Arabic Standard Time", "Asia/Baghdad"],
  ["Turkey Standard Time", "Europe/Istanbul"],
  ["Arab Standard Time", "Asia/Riyadh"],
  ["Belarus Standard Time", "Europe/Minsk"],
  ["Russian Standard Time", "Europe/Moscow"],
  ["E. Africa Standard Time", "Africa/Nairobi"],
  ["Iran Standard Time", "Asia/Tehran"],
  ["Arabian Standard Time", "Asia/Dubai"],
  ["Astrakhan Standard Time", "Europe/Astrakhan"],
  ["Azerbaijan Standard Time", "Asia/Baku"],
  ["Russia Time Zone 3", "Europe/Samara"],
  ["Mauritius Standard Time", "Indian/Mauritius"],
  ["Saratov Standard Time", "Europe/Saratov"],
  ["Georgian Standard Time", "Asia/Tbilisi"],
  ["Volgograd Standard Time", "Europe/Volgograd"],
  ["Caucasus Standard Time", "Asia/Yerevan"],
  ["Afghanistan Standard Time", "Asia/Kabul"],
  ["West Asia Standard Time", "Asia/Tashkent"],
  ["Ekaterinburg Standard Time", "Asia/Yekaterinburg"],
  ["Pakistan Standard Time", "Asia/Karachi"],
  ["Qyzylorda Standard Time", "Asia/Qyzylorda"],
  ["India Standard Time", "Asia/Kolkata"],
  ["Sri Lanka Standard Time", "Asia/Colombo"],
  ["Nepal Standard Time", "Asia/Kathmandu"],
  ["Central Asia Standard Time", "Asia/Almaty"],
  ["Bangladesh Standard Time", "Asia/Dhaka"],
  ["Omsk Standard Time", "Asia/Omsk"],
  ["Myanmar Standard Time", "Asia/Yangon"],
  ["SE Asia Standard Time", "Asia/Bangkok"],
  ["Altai Standard Time", "Asia/Barnaul"],
  ["W. Mongolia Standard Time", "Asia/Hovd"],
  ["North Asia Standard Time", "Asia/Krasnoyarsk"],
  ["N. Central Asia Standard Time", "Asia/Novosibirsk"],
  ["Tomsk Standard Time", "Asia/Tomsk"],
  ["China Standard Time", "Asia/Shanghai"],
  ["North Asia East Standard Time", "Asia/Irkutsk"],
  ["Singapore Standard Time", "Asia/Singapore"],
  ["Malay Peninsula Standard Time", "Asia/Singapore"],
  ["W. Australia Standard Time", "Australia/Perth"],
  ["Taipei Standard Time", "Asia/Taipei"],
  ["Ulaanbaatar Standard Time", "Asia/Ulaanbaatar"],
  ["Aus Central W. Standard Time", "Australia/Eucla"],
  ["Transbaikal Standard Time", "Asia/Chita"],
  ["Tokyo Standard Time", "Asia/Tokyo"],
  ["Japan Standard Time", "Asia/Tokyo"],
  ["North Korea Standard Time", "Asia/Pyongyang"],
  ["Korea Standard Time", "Asia/Seoul"],
  ["Yakutsk Standard Time", "Asia/Yakutsk"],
  ["Cen. Australia Standard Time", "Australia/Adelaide"],
  ["AUS Central Standard Time", "Australia/Darwin"],
  ["E. Australia Standard Time", "Australia/Brisbane"],
  ["AUS Eastern Standard Time", "Australia/Sydney"],
  ["Australian Eastern Standard Time", "Australia/Sydney"],
  ["West Pacific Standard Time", "Pacific/Port_Moresby"],
  ["Tasmania Standard Time", "Australia/Hobart"],
  ["Vladivostok Standard Time", "Asia/Vladivostok"],
  ["Lord Howe Standard Time", "Australia/Lord_Howe"],
  ["Bougainville Standard Time", "Pacific/Bougainville"],
  ["Russia Time Zone 10", "Asia/Srednekolymsk"],
  ["Magadan Standard Time", "Asia/Magadan"],
  ["Norfolk Standard Time", "Pacific/Norfolk"],
  ["Sakhalin Standard Time", "Asia/Sakhalin"],
  ["Central Pacific Standard Time", "Pacific/Guadalcanal"],
  ["Russia Time Zone 11", "Asia/Kamchatka"],
  ["New Zealand Standard Time", "Pacific/Auckland"],
  ["UTC+12", "Etc/GMT-12"],
  ["Fiji Standard Time", "Pacific/Fiji"],
  ["Chatham Islands Standard Time", "Pacific/Chatham"],
  ["UTC+13", "Etc/GMT-13"],
  ["Tonga Standard Time", "Pacific/Tongatapu"],
  ["Samoa Standard Time", "Pacific/Apia"],
  ["Line Islands Standard Time", "Pacific/Kiritimati"],
];

export const WINDOWS_TZ_TO_IANA: ReadonlyMap<string, string> = new Map(
  WINDOWS_TZ_ENTRIES.map(([win, iana]) => [win.toLowerCase(), iana]),
);

function normalizeDisplayTzKey(raw: string): string {
  return raw
    .trim()
    .replace(/\u2212/g, "-")
    .replace(/^\(GMT/i, "(UTC")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Outlook / Exchange display-name TZIDs (`(UTC±HH:MM) ...` / `(GMT±HH:MM) ...`) mapped to
 * canonical IANA zones so DST rules apply accurately even without a `VTIMEZONE` block.
 */
const OUTLOOK_DISPLAY_TZ_ENTRIES: ReadonlyArray<readonly [string, string]> = [
  ["(UTC-12:00) International Date Line West", "Etc/GMT+12"],
  ["(UTC-11:00) Coordinated Universal Time-11", "Etc/GMT+11"],
  ["(UTC-10:00) Hawaii", "Pacific/Honolulu"],
  ["(UTC-09:00) Alaska", "America/Anchorage"],
  ["(UTC-08:00) Baja California", "America/Tijuana"],
  ["(UTC-08:00) Pacific Time (US & Canada)", "America/Los_Angeles"],
  ["(UTC-07:00) Arizona", "America/Phoenix"],
  ["(UTC-07:00) Chihuahua, La Paz, Mazatlan", "America/Mazatlan"],
  ["(UTC-07:00) Mountain Time (US & Canada)", "America/Denver"],
  ["(UTC-06:00) Central America", "America/Guatemala"],
  ["(UTC-06:00) Central Time (US & Canada)", "America/Chicago"],
  ["(UTC-06:00) Guadalajara, Mexico City, Monterrey", "America/Mexico_City"],
  ["(UTC-06:00) Saskatchewan", "America/Regina"],
  ["(UTC-05:00) Bogota, Lima, Quito, Rio Branco", "America/Bogota"],
  ["(UTC-05:00) Bogota, Lima, Quito", "America/Bogota"],
  ["(UTC-05:00) Chetumal", "America/Cancun"],
  ["(UTC-05:00) Eastern Time (US & Canada)", "America/New_York"],
  ["(UTC-05:00) Indiana (East)", "America/Indianapolis"],
  ["(UTC-04:00) Atlantic Time (Canada)", "America/Halifax"],
  ["(UTC-04:00) Caracas", "America/Caracas"],
  ["(UTC-04:00) Georgetown, La Paz, Manaus, San Juan", "America/La_Paz"],
  ["(UTC-04:00) Santiago", "America/Santiago"],
  ["(UTC-03:30) Newfoundland", "America/St_Johns"],
  ["(UTC-03:00) Brasilia", "America/Sao_Paulo"],
  ["(UTC-03:00) City of Buenos Aires", "America/Buenos_Aires"],
  ["(UTC-03:00) Buenos Aires", "America/Buenos_Aires"],
  ["(UTC-03:00) Greenland", "America/Godthab"],
  ["(UTC-03:00) Montevideo", "America/Montevideo"],
  ["(UTC-02:00) Coordinated Universal Time-02", "Etc/GMT+2"],
  ["(UTC-01:00) Azores", "Atlantic/Azores"],
  ["(UTC-01:00) Cabo Verde Is.", "Atlantic/Cape_Verde"],
  ["(UTC) Coordinated Universal Time", "Etc/UTC"],
  ["(UTC+00:00) Coordinated Universal Time", "Etc/UTC"],
  ["(UTC+00:00) Dublin, Edinburgh, Lisbon, London", "Europe/London"],
  ["(UTC) Dublin, Edinburgh, Lisbon, London", "Europe/London"],
  ["(UTC+00:00) Monrovia, Reykjavik", "Atlantic/Reykjavik"],
  ["(UTC) Monrovia, Reykjavik", "Atlantic/Reykjavik"],
  ["(UTC+00:00) Casablanca", "Africa/Casablanca"],
  ["(UTC+01:00) Amsterdam, Berlin, Bern, Rome, Stockholm, Vienna", "Europe/Berlin"],
  ["(UTC+01:00) Belgrade, Bratislava, Budapest, Ljubljana, Prague", "Europe/Budapest"],
  ["(UTC+01:00) Brussels, Copenhagen, Madrid, Paris", "Europe/Paris"],
  ["(UTC+01:00) Sarajevo, Skopje, Warsaw, Zagreb", "Europe/Warsaw"],
  ["(UTC+01:00) West Central Africa", "Africa/Lagos"],
  ["(UTC+02:00) Athens, Bucharest", "Europe/Bucharest"],
  ["(UTC+02:00) Beirut", "Asia/Beirut"],
  ["(UTC+02:00) Cairo", "Africa/Cairo"],
  ["(UTC+02:00) Harare, Pretoria", "Africa/Johannesburg"],
  ["(UTC+02:00) Helsinki, Kyiv, Riga, Sofia, Tallinn, Vilnius", "Europe/Helsinki"],
  ["(UTC+02:00) Jerusalem", "Asia/Jerusalem"],
  ["(UTC+03:00) Baghdad", "Asia/Baghdad"],
  ["(UTC+03:00) Istanbul", "Europe/Istanbul"],
  ["(UTC+03:00) Kuwait, Riyadh", "Asia/Riyadh"],
  ["(UTC+03:00) Minsk", "Europe/Minsk"],
  ["(UTC+03:00) Moscow, St. Petersburg", "Europe/Moscow"],
  ["(UTC+03:00) Moscow, St. Petersburg, Volgograd", "Europe/Moscow"],
  ["(UTC+03:00) Nairobi", "Africa/Nairobi"],
  ["(UTC+03:30) Tehran", "Asia/Tehran"],
  ["(UTC+04:00) Abu Dhabi, Muscat", "Asia/Dubai"],
  ["(UTC+04:00) Baku", "Asia/Baku"],
  ["(UTC+04:00) Tbilisi", "Asia/Tbilisi"],
  ["(UTC+04:00) Yerevan", "Asia/Yerevan"],
  ["(UTC+04:30) Kabul", "Asia/Kabul"],
  ["(UTC+05:00) Islamabad, Karachi", "Asia/Karachi"],
  ["(UTC+05:00) Ashgabat, Tashkent", "Asia/Tashkent"],
  ["(UTC+05:30) Chennai, Kolkata, Mumbai, New Delhi", "Asia/Kolkata"],
  ["(UTC+05:30) Sri Jayawardenepura", "Asia/Colombo"],
  ["(UTC+05:45) Kathmandu", "Asia/Kathmandu"],
  ["(UTC+06:00) Astana", "Asia/Almaty"],
  ["(UTC+06:00) Dhaka", "Asia/Dhaka"],
  ["(UTC+06:30) Yangon (Rangoon)", "Asia/Yangon"],
  ["(UTC+07:00) Bangkok, Hanoi, Jakarta", "Asia/Bangkok"],
  ["(UTC+08:00) Beijing, Chongqing, Hong Kong, Urumqi", "Asia/Shanghai"],
  ["(UTC+08:00) Kuala Lumpur, Singapore", "Asia/Singapore"],
  ["(UTC+08:00) Perth", "Australia/Perth"],
  ["(UTC+08:00) Taipei", "Asia/Taipei"],
  ["(UTC+08:00) Ulaanbaatar", "Asia/Ulaanbaatar"],
  ["(UTC+09:00) Osaka, Sapporo, Tokyo", "Asia/Tokyo"],
  ["(UTC+09:00) Seoul", "Asia/Seoul"],
  ["(UTC+09:30) Adelaide", "Australia/Adelaide"],
  ["(UTC+09:30) Darwin", "Australia/Darwin"],
  ["(UTC+10:00) Brisbane", "Australia/Brisbane"],
  ["(UTC+10:00) Canberra, Melbourne, Sydney", "Australia/Sydney"],
  ["(UTC+10:00) Guam, Port Moresby", "Pacific/Port_Moresby"],
  ["(UTC+10:00) Hobart", "Australia/Hobart"],
  ["(UTC+10:00) Vladivostok", "Asia/Vladivostok"],
  ["(UTC+11:00) Solomon Is., New Caledonia", "Pacific/Guadalcanal"],
  ["(UTC+12:00) Auckland, Wellington", "Pacific/Auckland"],
  ["(UTC+12:00) Fiji", "Pacific/Fiji"],
  ["(UTC+13:00) Nuku'alofa", "Pacific/Tongatapu"],
  ["(UTC+13:00) Samoa", "Pacific/Apia"],
];

export const OUTLOOK_DISPLAY_TZ_TO_IANA: ReadonlyMap<string, string> = new Map(
  OUTLOOK_DISPLAY_TZ_ENTRIES.map(([display, iana]) => [normalizeDisplayTzKey(display), iana]),
);

const dtfCache = new Map<string, Intl.DateTimeFormat | null>();

function getIanaFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = dtfCache.get(timeZone);
  if (cached !== undefined) return cached;
  try {
    const dtf = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    dtfCache.set(timeZone, dtf);
    return dtf;
  } catch {
    dtfCache.set(timeZone, null);
    return null;
  }
}

export function isValidIanaTimeZone(tz: string): boolean {
  return getIanaFormatter(tz) !== null;
}

/** Parses RFC 5545 offset strings (`-0500`, `+0530`, `-05:00`, `+001932`) into milliseconds. */
export function parseIcsOffsetMs(raw: string): number | null {
  const m = raw.trim().match(/^([+-])(\d{2}):?(\d{2})(?::?(\d{2}))?$/);
  if (!m) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const hours = Number(m[2]);
  const minutes = Number(m[3]);
  const seconds = m[4] ? Number(m[4]) : 0;
  if (hours > 14 || minutes > 59 || seconds > 59) return null;
  return sign * (hours * 3600 + minutes * 60 + seconds) * 1000;
}

function parseWallClockDateTime(raw: string): WallClockTuple | null {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  if (!m) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: Number(m[6]),
  };
}

/**
 * Extracts `VTIMEZONE` definitions (`STANDARD` and `DAYLIGHT` observances) from unfolded
 * RFC 5545 calendar lines so unknown or custom `TZID`s can still convert using `TZOFFSETTO`.
 */
export function parseIcsVtimezones(lines: readonly string[]): Map<string, ParsedVtimezone> {
  const result = new Map<string, ParsedVtimezone>();
  const stack: string[] = [];

  let currentTzid = "";
  let observances: ParsedVtimezoneObservance[] = [];
  let obsKind: "STANDARD" | "DAYLIGHT" | null = null;
  let obsDtstart: WallClockTuple | null = null;
  let obsFromMs: number | null = null;
  let obsToMs: number | null = null;
  let obsRrule: string | null = null;
  let obsRdates: WallClockTuple[] = [];

  for (const line of lines) {
    const upper = line.trim().toUpperCase();
    if (upper.startsWith("BEGIN:")) {
      const comp = upper.slice(6).trim();
      stack.push(comp);
      if (comp === "VTIMEZONE") {
        currentTzid = "";
        observances = [];
      } else if (
        (comp === "STANDARD" || comp === "DAYLIGHT") &&
        stack[stack.length - 2] === "VTIMEZONE"
      ) {
        obsKind = comp;
        obsDtstart = null;
        obsFromMs = null;
        obsToMs = null;
        obsRrule = null;
        obsRdates = [];
      }
      continue;
    }
    if (upper.startsWith("END:")) {
      const comp = upper.slice(4).trim();
      const top = stack[stack.length - 1];
      if ((comp === "STANDARD" || comp === "DAYLIGHT") && top === comp && obsKind === comp) {
        if (obsToMs !== null) {
          observances.push({
            kind: obsKind,
            dtstart: obsDtstart,
            tzoffsetFromMs: obsFromMs ?? obsToMs,
            tzoffsetToMs: obsToMs,
            rrule: obsRrule,
            rdates: obsRdates,
          });
        }
        obsKind = null;
      } else if (comp === "VTIMEZONE" && top === "VTIMEZONE") {
        if (currentTzid && observances.length > 0) {
          const parsed: ParsedVtimezone = { tzid: currentTzid, observances };
          result.set(currentTzid, parsed);
          result.set(currentTzid.toLowerCase(), parsed);
        }
        currentTzid = "";
        observances = [];
      }
      if (top === comp) stack.pop();
      continue;
    }

    const top = stack[stack.length - 1];
    if (top !== "VTIMEZONE" && top !== "STANDARD" && top !== "DAYLIGHT") continue;

    const parsedLine = parseIcsContentLine(line);
    if (!parsedLine) continue;

    if (top === "VTIMEZONE") {
      if (parsedLine.name === "TZID") {
        currentTzid = unquoteIcsParamValue(parsedLine.value.trim());
      }
      continue;
    }

    if (stack[stack.length - 2] !== "VTIMEZONE") continue;
    switch (parsedLine.name) {
      case "DTSTART":
        obsDtstart = parseWallClockDateTime(parsedLine.value);
        break;
      case "TZOFFSETFROM":
        obsFromMs = parseIcsOffsetMs(parsedLine.value);
        break;
      case "TZOFFSETTO":
        obsToMs = parseIcsOffsetMs(parsedLine.value);
        break;
      case "RRULE":
        obsRrule = parsedLine.value.trim().toUpperCase();
        break;
      case "RDATE":
        for (const tok of parsedLine.value.split(",")) {
          const dt = parseWallClockDateTime(tok);
          if (dt) obsRdates.push(dt);
        }
        break;
    }
  }

  return result;
}

/** Extracts an explicit fixed offset from strings like `(UTC-05:00) ...` or `UTC+05:30` or `GMT-04:00`. */
function parseFixedOffsetFromTzid(tzid: string): number | null {
  const normalized = tzid.trim().replace(/\u2212/g, "-");
  const paren = normalized.match(/^\((?:UTC|GMT)\s*([+-]\d{2}:\d{2})\)/i);
  if (paren?.[1]) return parseIcsOffsetMs(paren[1]);
  if (/^\((?:UTC|GMT)\)/i.test(normalized)) return 0;
  const bare = normalized.match(/^(?:UTC|GMT)\s*([+-]\d{2}:?\d{2})$/i);
  if (bare?.[1]) return parseIcsOffsetMs(bare[1]);
  return null;
}

function tryExtractIanaFromPrefixedTzid(raw: string): string | null {
  if (!raw.startsWith("/")) return null;
  const stripped = raw.replace(/^\/+/, "");
  if (isValidIanaTimeZone(stripped)) return stripped;
  const parts = stripped.split("/").filter(Boolean);
  for (const suffixLen of [3, 2]) {
    if (parts.length >= suffixLen) {
      const candidate = parts.slice(parts.length - suffixLen).join("/");
      if (isValidIanaTimeZone(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Resolves an ICS `TZID` parameter value into an IANA timezone, a parsed `VTIMEZONE` fallback,
 * or a fixed UTC offset. Returns `null` when unrecognized (caller falls back to local wall clock).
 */
export function resolveIcsTimezone(
  rawTzid: string | undefined,
  vtimezones?: ReadonlyMap<string, ParsedVtimezone>,
): ResolvedIcsTimezone | null {
  if (!rawTzid) return null;
  const cleaned = unquoteIcsParamValue(rawTzid.trim());
  if (!cleaned) return null;

  const winIana = WINDOWS_TZ_TO_IANA.get(cleaned.toLowerCase());
  if (winIana && isValidIanaTimeZone(winIana)) {
    return { kind: "iana", timeZone: winIana };
  }

  const outlookIana = OUTLOOK_DISPLAY_TZ_TO_IANA.get(normalizeDisplayTzKey(cleaned));
  if (outlookIana && isValidIanaTimeZone(outlookIana)) {
    return { kind: "iana", timeZone: outlookIana };
  }

  if (isValidIanaTimeZone(cleaned)) {
    return { kind: "iana", timeZone: cleaned };
  }

  const prefixedIana = tryExtractIanaFromPrefixedTzid(cleaned);
  if (prefixedIana) {
    return { kind: "iana", timeZone: prefixedIana };
  }

  if (vtimezones) {
    const vtz = vtimezones.get(cleaned) ?? vtimezones.get(cleaned.toLowerCase());
    if (vtz) {
      return { kind: "vtimezone", vtimezone: vtz };
    }
  }

  const fixedOffsetMs = parseFixedOffsetFromTzid(cleaned);
  if (fixedOffsetMs !== null) {
    return { kind: "fixed_offset", offsetMs: fixedOffsetMs };
  }

  return null;
}

const VTIMEZONE_DAY_TO_JS: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

function resolveYearlyObservanceTransitionDays(
  year: number,
  month1: number,
  byDayRaw: string | undefined,
  byMonthDayRaw: string | undefined,
  fallbackDay: number,
): number[] {
  const lastDay = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  if (byDayRaw) {
    const days: number[] = [];
    for (const tok of byDayRaw.split(",")) {
      const m = tok.trim().match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
      if (!m) continue;
      const ord = m[1] ? Number(m[1]) : null;
      const dow = VTIMEZONE_DAY_TO_JS[m[2] as string];
      if (dow === undefined || ord === 0) continue;
      const matches: number[] = [];
      for (let d = 1; d <= lastDay; d += 1) {
        if (new Date(Date.UTC(year, month1 - 1, d)).getUTCDay() === dow) {
          matches.push(d);
        }
      }
      if (ord === null) {
        days.push(...matches);
      } else if (ord > 0) {
        const picked = matches[ord - 1];
        if (picked !== undefined) days.push(picked);
      } else {
        const picked = matches[matches.length + ord];
        if (picked !== undefined) days.push(picked);
      }
    }
    return days;
  }
  if (byMonthDayRaw) {
    const days: number[] = [];
    for (const tok of byMonthDayRaw.split(",")) {
      const num = Number(tok.trim());
      if (!Number.isInteger(num) || num === 0) continue;
      const d = num > 0 ? num : lastDay + 1 + num;
      if (d >= 1 && d <= lastDay) days.push(d);
    }
    return days;
  }
  return fallbackDay <= lastDay ? [fallbackDay] : [];
}

function collectObservanceTransitionsUtcMs(
  obs: ParsedVtimezoneObservance,
  aroundYear: number,
): number[] {
  const out: number[] = [];
  const pushWall = (w: WallClockTuple) => {
    out.push(Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - obs.tzoffsetFromMs);
  };

  if (obs.dtstart) pushWall(obs.dtstart);
  for (const rd of obs.rdates) pushWall(rd);

  if (obs.rrule && obs.dtstart) {
    const parts = new Map<string, string>();
    for (const seg of obs.rrule.split(";")) {
      const eq = seg.indexOf("=");
      if (eq !== -1) {
        parts.set(
          seg.slice(0, eq).trim().toUpperCase(),
          seg
            .slice(eq + 1)
            .trim()
            .toUpperCase(),
        );
      }
    }
    if (parts.get("FREQ") === "YEARLY") {
      const interval = Math.max(1, Number(parts.get("INTERVAL") ?? "1") || 1);
      const startYear = obs.dtstart.year;
      const dtstartUtc =
        Date.UTC(
          obs.dtstart.year,
          obs.dtstart.month - 1,
          obs.dtstart.day,
          obs.dtstart.hour,
          obs.dtstart.minute,
          obs.dtstart.second,
        ) - obs.tzoffsetFromMs;
      const untilRaw = parts.get("UNTIL");
      let untilUtc = Number.POSITIVE_INFINITY;
      if (untilRaw) {
        const u = parseWallClockDateTime(untilRaw);
        if (u) {
          untilUtc = untilRaw.endsWith("Z")
            ? Date.UTC(u.year, u.month - 1, u.day, u.hour, u.minute, u.second)
            : Date.UTC(u.year, u.month - 1, u.day, u.hour, u.minute, u.second) - obs.tzoffsetFromMs;
        }
      }
      const months = parts.get("BYMONTH")
        ? (parts.get("BYMONTH") as string)
            .split(",")
            .map(Number)
            .filter((n) => Number.isInteger(n) && n >= 1 && n <= 12)
        : [obs.dtstart.month];
      const byDay = parts.get("BYDAY");
      const byMonthDay = parts.get("BYMONTHDAY");

      for (let y = aroundYear - 1; y <= aroundYear + 1; y += 1) {
        if (y < startYear) continue;
        if ((y - startYear) % interval !== 0) continue;
        for (const m1 of months) {
          const days = resolveYearlyObservanceTransitionDays(
            y,
            m1,
            byDay,
            byMonthDay,
            obs.dtstart.day,
          );
          for (const d of days) {
            const utc =
              Date.UTC(y, m1 - 1, d, obs.dtstart.hour, obs.dtstart.minute, obs.dtstart.second) -
              obs.tzoffsetFromMs;
            if (utc >= dtstartUtc && utc <= untilUtc) {
              out.push(utc);
            }
          }
        }
      }
    }
  }

  return out;
}

function resolveVtimezoneOffsetMs(vtz: ParsedVtimezone, wall: WallClockTuple): number {
  if (vtz.observances.length === 1) {
    return vtz.observances[0]?.tzoffsetToMs ?? 0;
  }
  const firstOffset = vtz.observances[0]?.tzoffsetToMs ?? 0;
  if (vtz.observances.every((o) => o.tzoffsetToMs === firstOffset)) {
    return firstOffset;
  }

  const wallAsUtc = Date.UTC(
    wall.year,
    wall.month - 1,
    wall.day,
    wall.hour,
    wall.minute,
    wall.second,
  );
  const transitions: Array<{ utcMs: number; offsetToMs: number; offsetFromMs: number }> = [];
  for (const obs of vtz.observances) {
    for (const utcMs of collectObservanceTransitionsUtcMs(obs, wall.year)) {
      transitions.push({
        utcMs,
        offsetToMs: obs.tzoffsetToMs,
        offsetFromMs: obs.tzoffsetFromMs,
      });
    }
  }
  transitions.sort((a, b) => a.utcMs - b.utcMs);

  const fallbackOffset =
    vtz.observances.find((o) => o.kind === "STANDARD")?.tzoffsetToMs ?? firstOffset;

  const pickOffsetForUtc = (utcMs: number): number => {
    let chosen: number | null = null;
    for (const tr of transitions) {
      if (tr.utcMs <= utcMs) {
        chosen = tr.offsetToMs;
      } else {
        break;
      }
    }
    return chosen ?? transitions[0]?.offsetFromMs ?? fallbackOffset;
  };

  const pass1Offset = pickOffsetForUtc(wallAsUtc - fallbackOffset);
  const pass2Offset = pickOffsetForUtc(wallAsUtc - pass1Offset);
  return pass2Offset;
}

/**
 * Converts a wall-clock date/time in a resolved ICS timezone (IANA, `VTIMEZONE`, or fixed offset)
 * into a UTC `Date` instance with 2-pass DST offset convergence.
 */
export function zonedWallClockToDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  tz: ResolvedIcsTimezone | string,
): Date | null {
  const resolved: ResolvedIcsTimezone | null = typeof tz === "string" ? resolveIcsTimezone(tz) : tz;
  if (!resolved) return null;

  const wallAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);

  if (resolved.kind === "fixed_offset") {
    return new Date(wallAsUtc - resolved.offsetMs);
  }

  if (resolved.kind === "vtimezone") {
    const offsetMs = resolveVtimezoneOffsetMs(resolved.vtimezone, {
      year,
      month,
      day,
      hour,
      minute,
      second,
    });
    return new Date(wallAsUtc - offsetMs);
  }

  const dtf = getIanaFormatter(resolved.timeZone);
  if (!dtf) return null;

  const computeOffset = (utcMs: number): number => {
    const parts = Object.fromEntries(
      dtf.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value]),
    );
    const tzHour = Number(parts.hour) === 24 ? 0 : Number(parts.hour);
    const tzAsUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      tzHour,
      Number(parts.minute),
      Number(parts.second),
    );
    return tzAsUtc - utcMs;
  };

  const offset0 = computeOffset(wallAsUtc);
  const pass1 = wallAsUtc - offset0;
  const offset1 = computeOffset(pass1);
  const pass2 = wallAsUtc - offset1;
  // During a spring-forward gap (non-existent wall clock), pass2 bounces backward across the gap;
  // keeping pass1 advances cleanly over the gap per RFC 5545 §3.3.5.
  if (computeOffset(pass2) !== offset1) {
    return new Date(pass1);
  }
  return new Date(pass2);
}
