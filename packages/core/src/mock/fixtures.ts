/**
 * Display data for MockCore. Everything here is invented and public-shaped: names, titles, `.example` domains and
 * `0x…` addresses derived from a label. There is no key material, and nothing is named key, secret, seed or mnemonic.
 * Words follow Brief 03: card, card type, card granter, My Cards.
 */
import type {
  CardFaceView,
  CardStatus,
  CardView,
  FinePrintItem,
  HistoryItemView,
  OthersCardView,
  PersonView,
  ServiceView,
  TrustChainView,
} from "../wallet-core";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A stable fake public address (40 hex characters) from a label. Not derived from anything secret. */
export function fakeAddress(label: string): string {
  let out = "";
  for (let i = 0; out.length < 40; i++) {
    let h = (0x811c9dc5 ^ i) >>> 0;
    for (const ch of `${label}:${i}`) {
      h ^= ch.charCodeAt(0);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, "0");
  }
  return `0x${out.slice(0, 40)}`;
}

const iso = (ms: number): string => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// People and communities
// ---------------------------------------------------------------------------

export const HOLDER_NAME = "Lena Ortiz";

export interface FixturePerson {
  readonly name: string;
  readonly title: string;
  readonly card: string;
}

const person = (key: string, name: string, title: string): FixturePerson => ({ name, title, card: fakeAddress(`person:${key}`) });

export const PEOPLE = {
  jo: person("jo", "Jo Alvarez", "Volunteer lead"),
  priya: person("priya", "Priya Raman", "Coordinator"),
  sam: person("sam", "Sam Okafor", "Librarian"),
  marguerite: person("marguerite", "Marguerite Dubois", "Farm manager"),
  dana: person("dana", "Dana Whitfield", "Founder"),
} as const satisfies Record<string, FixturePerson>;

export const personView = (p: FixturePerson): PersonView => ({ name: p.name, title: p.title, card: p.card });

export interface FixtureCommunity {
  readonly name: string;
  readonly domain: string;
}

export const COMMUNITIES = {
  maple: { name: "Maple Street Farm", domain: "maplestreetfarm.example" },
  riverside: { name: "Riverside Tool Library", domain: "riversidetools.example" },
  northside: { name: "Northside Mutual Aid", domain: "northsidemutualaid.example" },
  lab: { name: "Relationality Lab", domain: "relationalitylab.example" },
} as const satisfies Record<string, FixtureCommunity>;

export type CommunityKey = keyof typeof COMMUNITIES;

/** The domain that confirms a community's card types; a placeholder for a community the fixtures do not know. */
export function domainForCommunity(name: string): string {
  return Object.values(COMMUNITIES).find((c) => c.name === name)?.domain ?? "community.example";
}

// ---------------------------------------------------------------------------
// Services (the tiles on "What this card unlocks")
// ---------------------------------------------------------------------------

const service = (community: CommunityKey, slug: string, name: string, description: string): ServiceView => ({
  id: `${community}-${slug}`,
  name,
  description,
  host: `${slug}.${COMMUNITIES[community].domain}`,
});

export const SERVICES_BY_COMMUNITY: Record<CommunityKey, readonly ServiceView[]> = {
  maple: [
    service("maple", "shifts", "Volunteer shifts", "Sign up for a shift on the farm."),
    service("maple", "seeds", "Seed swap", "Trade seeds with other members."),
  ],
  riverside: [service("riverside", "catalogue", "Tool catalogue", "See what is on the shelves and reserve it.")],
  northside: [service("northside", "requests", "Meal requests", "Ask for a meal or offer one.")],
  lab: [],
};

export const servicesForCommunity = (name: string): readonly ServiceView[] => {
  const key = (Object.keys(COMMUNITIES) as CommunityKey[]).find((k) => COMMUNITIES[k].name === name);
  return key ? SERVICES_BY_COMMUNITY[key] : [];
};

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

export interface FixtureCardRecord {
  readonly card: CardView;
  readonly services: readonly ServiceView[];
  /** ISO date, or null for "No end date". */
  readonly expiresAt: string | null;
}

interface CardSpec {
  readonly label: string;
  readonly community: CommunityKey;
  readonly typeLabel: string;
  readonly offeredBy?: FixturePerson;
  readonly holderName?: string;
  readonly status: (now: number) => CardStatus;
  readonly sinceDaysAgo: number;
  readonly extraFinePrint?: readonly FinePrintItem[];
  readonly expiresInDays?: number;
}

const verified = (now: number): CardStatus => ({ kind: "verified", checkedAt: iso(now - 5 * 60_000) });

function buildCard(spec: CardSpec, now: number): FixtureCardRecord {
  const community = COMMUNITIES[spec.community];
  const holderName = spec.holderName ?? HOLDER_NAME;
  const face: CardFaceView = {
    communityName: community.name,
    typeLabel: spec.typeLabel,
    holderName,
    ...(spec.offeredBy ? { offeredBy: personView(spec.offeredBy) } : {}),
    finePrint: [
      { label: "Holder since", value: iso(now - spec.sinceDaysAgo * DAY) },
      ...(spec.offeredBy ? [{ label: "Invited by", value: spec.offeredBy.name }] : []),
      ...(spec.extraFinePrint ?? []),
    ],
  };
  const services = SERVICES_BY_COMMUNITY[spec.community];
  return {
    card: { id: fakeAddress(`card:${spec.label}`), face, status: spec.status(now), hasServices: services.length > 0 },
    services,
    expiresAt: spec.expiresInDays === undefined ? null : iso(now + spec.expiresInDays * DAY),
  };
}

const STACK_SPECS: readonly CardSpec[] = [
  { label: "northside-member", community: "northside", typeLabel: "Member", offeredBy: PEOPLE.priya, status: verified, sinceDaysAgo: 120 },
  { label: "riverside-borrower", community: "riverside", typeLabel: "Borrower", offeredBy: PEOPLE.sam, status: verified, sinceDaysAgo: 90 },
  { label: "maple-volunteer-lead", community: "maple", typeLabel: "Volunteer lead", offeredBy: PEOPLE.marguerite, status: verified, sinceDaysAgo: 60 },
  { label: "maple-member", community: "maple", typeLabel: "Member", offeredBy: PEOPLE.jo, status: verified, sinceDaysAgo: 200 },
];

const EARLY_ADOPTER_SPEC: CardSpec = {
  label: "lab-early-adopter",
  community: "lab",
  typeLabel: "Early Adopter",
  offeredBy: PEOPLE.dana,
  status: verified,
  sinceDaysAgo: 1,
  extraFinePrint: [{ label: "First 100" }],
};

/** The four cards of the kit preview, in stack order (the last is the front card). All verified. */
export const buildStackCards = (now: number): FixtureCardRecord[] => STACK_SPECS.map((s) => buildCard(s, now));

/** The Early Adopter card: it lists no sites, so it shows the designed "Nothing to open yet" state (D6). */
export const buildEarlyAdopterCard = (now: number): FixtureCardRecord => buildCard(EARLY_ADOPTER_SPEC, now);

/** One card in every `CardStatus` kind, for previews and tests. */
export function buildCardsInEveryStatus(now: number): FixtureCardRecord[] {
  const statuses: { label: string; status: (n: number) => CardStatus }[] = [
    { label: "status-checking", status: () => ({ kind: "checking" }) },
    { label: "status-verified", status: verified },
    { label: "status-limited", status: (n) => ({ kind: "limited", checkedAt: iso(n - 2 * HOUR) }) },
    { label: "status-ended-revoked", status: (n) => ({ kind: "ended", reason: "revoked", since: iso(n - 3 * DAY) }) },
    { label: "status-ended-expired", status: (n) => ({ kind: "ended", reason: "expired", since: iso(n - DAY) }) },
    { label: "status-could-not-check", status: (n) => ({ kind: "could-not-check", lastCheckedAt: iso(n - 4 * DAY) }) },
  ];
  const communities: CommunityKey[] = ["maple", "riverside", "northside", "maple", "riverside", "northside"];
  return statuses.map((s, i) =>
    buildCard(
      { label: s.label, community: communities[i] ?? "maple", typeLabel: "Member", offeredBy: PEOPLE.jo, status: s.status, sinceDaysAgo: 30 + i },
      now,
    ),
  );
}

// ---------------------------------------------------------------------------
// History and trust
// ---------------------------------------------------------------------------

/** One entry of every `HistoryItemView.kind`. */
export function buildHistoryOfEveryKind(now: number): HistoryItemView[] {
  return [
    { at: iso(now - 200 * DAY), kind: "given", byName: PEOPLE.jo.name },
    { at: iso(now - 150 * DAY), kind: "endorsement", byName: PEOPLE.priya.name, text: "Always helps set up the Saturday market." },
    { at: iso(now - 100 * DAY), kind: "note", byName: PEOPLE.marguerite.name, text: "Moved to the Tuesday crew." },
    { at: iso(now - 60 * DAY), kind: "name-changed" },
    { at: iso(now - 30 * DAY), kind: "concern", byName: PEOPLE.sam.name, text: "Tools came back late twice." },
    { at: iso(now - 10 * DAY), kind: "limited" },
    { at: iso(now - 3 * DAY), kind: "ended" },
  ];
}

/** The History a card shows, in time order, matching its status. */
export function buildHistoryFor(card: CardView, now: number): HistoryItemView[] {
  const all = buildHistoryOfEveryKind(now);
  const status = card.status.kind;
  const keep = new Set<HistoryItemView["kind"]>(["given", "endorsement", "note", "name-changed"]);
  if (status === "limited") keep.add("concern").add("limited");
  if (status === "ended") keep.add("concern").add("limited").add("ended");
  return all.filter((h) => keep.has(h.kind)).map((h) => (h.kind === "given" && card.face.offeredBy ? { ...h, byName: card.face.offeredBy.name } : h));
}

/** The chain for a card of the holder's own, or for someone else's card. */
export function buildTrustChain(face: CardFaceView, status: CardStatus, now: number, grantedAtMs?: number): TrustChainView {
  const problem: TrustChainView["problem"] =
    status.kind === "ended" ? "revoked" : status.kind === "limited" ? "limited" : status.kind === "could-not-check" ? "could-not-complete" : undefined;
  const granter = face.offeredBy;
  return {
    steps: [
      {
        kind: "holder",
        typeLabel: face.typeLabel,
        ...(granter ? { grantedBy: granter.name } : {}),
        ...(grantedAtMs !== undefined ? { grantedAt: iso(grantedAtMs) } : {}),
      },
      ...(granter
        ? [
            {
              kind: "card" as const,
              name: granter.name,
              typeLabel: granter.title ?? "Card granter",
              allowedToGive: `Can give ${face.typeLabel} cards`,
              card: granter.card,
            },
          ]
        : []),
      { kind: "community", name: face.communityName, domain: domainForCommunity(face.communityName), confirmed: status.kind !== "could-not-check" },
      { kind: "root" },
    ],
    checkedAt: iso(now),
    ...(problem ? { problem } : {}),
  };
}

/** Other people's cards, by pointer (C11). */
export function buildOthersCard(ref: string, now: number): OthersCardView | undefined {
  const entry = Object.values(PEOPLE).find((p) => p.card === ref);
  if (!entry) return undefined;
  const community = entry === PEOPLE.sam ? COMMUNITIES.riverside : entry === PEOPLE.dana ? COMMUNITIES.lab : entry === PEOPLE.priya ? COMMUNITIES.northside : COMMUNITIES.maple;
  const invitedBy = entry === PEOPLE.jo ? PEOPLE.marguerite : entry === PEOPLE.marguerite ? undefined : PEOPLE.jo;
  const face: CardFaceView = {
    communityName: community.name,
    typeLabel: entry.title,
    holderName: entry.name,
    ...(invitedBy ? { offeredBy: personView(invitedBy) } : {}),
    finePrint: [],
  };
  const status = verified(now);
  return {
    face,
    since: iso(now - 400 * DAY),
    canGive: entry === PEOPLE.jo ? "Can give Member cards" : `Can give ${entry.title} cards`,
    ...(invitedBy ? { invitedBy: personView(invitedBy) } : {}),
    trust: buildTrustChain(face, status, now, now - 400 * DAY),
  };
}

// ---------------------------------------------------------------------------
// Invites and login requests (reached through mock:// links)
// ---------------------------------------------------------------------------

export interface FixtureInvite {
  readonly face: CardFaceView;
  readonly services: readonly ServiceView[];
  readonly verifiedBy: string;
}

export function buildInviteFixture(kind: "maple-member" | "riverside-borrower"): FixtureInvite {
  if (kind === "riverside-borrower") {
    return {
      face: {
        communityName: COMMUNITIES.riverside.name,
        typeLabel: "Borrower",
        offeredBy: personView(PEOPLE.sam),
        finePrint: [{ label: "Invited by", value: PEOPLE.sam.name }],
      },
      services: SERVICES_BY_COMMUNITY.riverside,
      verifiedBy: COMMUNITIES.riverside.domain,
    };
  }
  return {
    face: {
      communityName: COMMUNITIES.maple.name,
      typeLabel: "Member",
      offeredBy: personView(PEOPLE.jo),
      finePrint: [{ label: "Invited by", value: PEOPLE.jo.name }],
    },
    services: SERVICES_BY_COMMUNITY.maple,
    verifiedBy: COMMUNITIES.maple.domain,
  };
}

export const LOGIN_SITE = {
  siteName: "Volunteer shifts",
  ownerName: COMMUNITIES.maple.name,
  host: `shifts.${COMMUNITIES.maple.domain}`,
  requiredCommunity: COMMUNITIES.maple.name,
  callbackUrl: `https://shifts.${COMMUNITIES.maple.domain}/login/callback`,
  startUrl: `https://shifts.${COMMUNITIES.maple.domain}/login/start`,
} as const;

export const NO_MATCH_SITE = { siteName: "Northside food bank", ownerName: "Northside Food Bank Co-op" } as const;

export const REDIRECT = { url: `https://shifts.${COMMUNITIES.maple.domain}/welcome`, host: `shifts.${COMMUNITIES.maple.domain}` } as const;

export const ROUTER_REGISTRATION_URL = "https://login.membershipcard.io/register";

/** A lead-in on invites that carry a granter's own message. Untrusted text, as far as `ui` is concerned. */
export const INVITE_MESSAGE = "Welcome to the farm. Come by on Saturday and we will show you around.";

export const START_TIMES = { HOUR, DAY } as const;
