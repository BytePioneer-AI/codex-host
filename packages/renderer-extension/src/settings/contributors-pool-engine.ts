import type {
  ContributorEntry,
  ContributorReleaseTag,
  ContributorsDataset,
  ContributorTier,
} from "./contributors-data.js";

export type PoolThemeMode = "light" | "dark";

export interface PoolThemePalette {
  readonly bgSpotTop: string;
  readonly bgSpotMid: string;
  readonly dotGrid: string;
  readonly watermarkTag: string;
  readonly watermarkSub: string;
  readonly badgeBase: string;
  readonly badgeShadow: string;
  readonly rimCoreHeroLight: string;
  readonly rimCoreHeroDark: string;
  readonly rimCoreHeroGlow: string;
  readonly rimCoreLight: string;
  readonly rimCoreDark: string;
  readonly rimCoreHalo: string;
  readonly rimActiveLight: string;
  readonly rimActiveDark: string;
  readonly rimActiveHalo: string;
  readonly rimRegularLight: string;
  readonly rimRegularDark: string;
  readonly rimRegularHalo: string;
  readonly rimCommunity: string;
  readonly rimHover: string;
  readonly hoverGlow: string;
  readonly searchRim: string;
  readonly searchGlow: string;
  readonly cohortLine: string;
  readonly cohortGlow: string;
  readonly cohortDot: string;
  readonly cohortRim: string;
  readonly specularTop: string;
  readonly specularBottom: string;
  readonly specularCrescent: string;
  readonly beamCore: string;
  readonly wakeColor: string;
  readonly vortexCore: string;
  readonly vortexRing: string;
  readonly vortexGlow: string;
  readonly shockwave: string;
  readonly coreRipple: string;
  readonly cursorGlow: string;
  readonly dustColor: string;
  readonly sweepCrescent: string;
  readonly sweepRim: string;
  readonly contactFlash: string;
  readonly ambientLink: string;
  readonly ambientDot: string;
}

export const POOL_THEMES: Readonly<Record<PoolThemeMode, PoolThemePalette>> = {
  dark: {
    bgSpotTop: "rgba(255, 255, 255, 0.04)",
    bgSpotMid: "rgba(167, 139, 250, 0.025)",
    dotGrid: "rgba(255, 255, 255, 0.045)",
    watermarkTag: "rgba(255, 255, 255, 0.06)",
    watermarkSub: "rgba(255, 255, 255, 0.14)",
    badgeBase: "#18181b",
    badgeShadow: "rgba(0, 0, 0, 0.42)",
    rimCoreHeroLight: "#fef3c7",
    rimCoreHeroDark: "#d97706",
    rimCoreHeroGlow: "rgba(245, 185, 66, 0.34)",
    rimCoreLight: "#fde68a",
    rimCoreDark: "#b45309",
    rimCoreHalo: "rgba(245, 185, 66, 0.22)",
    rimActiveLight: "#ddd6fe",
    rimActiveDark: "#7c3aed",
    rimActiveHalo: "rgba(167, 139, 250, 0.18)",
    rimRegularLight: "#bfdbfe",
    rimRegularDark: "#2563eb",
    rimRegularHalo: "rgba(96, 165, 250, 0.16)",
    rimCommunity: "rgba(255, 255, 255, 0.2)",
    rimHover: "#ffffff",
    hoverGlow: "rgba(255, 255, 255, 0.34)",
    searchRim: "#34d399",
    searchGlow: "rgba(52, 211, 153, 0.38)",
    cohortLine: "rgba(196, 181, 253, 0.54)",
    cohortGlow: "rgba(167, 139, 250, 0.28)",
    cohortDot: "#e9d5ff",
    cohortRim: "#c4b5fd",
    specularTop: "rgba(255, 255, 255, 0.26)",
    specularBottom: "rgba(0, 0, 0, 0.22)",
    specularCrescent: "rgba(255, 255, 255, 0.16)",
    beamCore: "rgba(245, 185, 66, 0.22)",
    wakeColor: "rgba(255, 255, 255, 0.13)",
    vortexCore: "rgba(167, 139, 250, 0.28)",
    vortexRing: "rgba(196, 181, 253, 0.44)",
    vortexGlow: "rgba(139, 92, 246, 0.14)",
    shockwave: "rgba(196, 181, 253, 0.42)",
    coreRipple: "rgba(245, 185, 66, 0.44)",
    cursorGlow: "rgba(226, 232, 240, 0.06)",
    dustColor: "rgba(226, 232, 240, 0.16)",
    sweepCrescent: "rgba(255, 255, 255, 0.4)",
    sweepRim: "rgba(255, 255, 255, 0.68)",
    contactFlash: "rgba(255, 252, 242, 0.72)",
    ambientLink: "rgba(196, 181, 253, 0.5)",
    ambientDot: "rgba(233, 213, 255, 0.92)",
  },
  light: {
    bgSpotTop: "rgba(255, 255, 255, 0.82)",
    bgSpotMid: "rgba(109, 40, 217, 0.02)",
    dotGrid: "rgba(15, 23, 42, 0.055)",
    watermarkTag: "rgba(15, 23, 42, 0.055)",
    watermarkSub: "rgba(15, 23, 42, 0.18)",
    badgeBase: "#ffffff",
    badgeShadow: "rgba(15, 23, 42, 0.14)",
    rimCoreHeroLight: "#f59e0b",
    rimCoreHeroDark: "#92400e",
    rimCoreHeroGlow: "rgba(217, 119, 6, 0.24)",
    rimCoreLight: "#fbbf24",
    rimCoreDark: "#b45309",
    rimCoreHalo: "rgba(217, 119, 6, 0.18)",
    rimActiveLight: "#8b5cf6",
    rimActiveDark: "#5b21b6",
    rimActiveHalo: "rgba(109, 40, 217, 0.14)",
    rimRegularLight: "#60a5fa",
    rimRegularDark: "#1d4ed8",
    rimRegularHalo: "rgba(29, 78, 216, 0.12)",
    rimCommunity: "rgba(15, 23, 42, 0.15)",
    rimHover: "#0f172a",
    hoverGlow: "rgba(15, 23, 42, 0.2)",
    searchRim: "#059669",
    searchGlow: "rgba(5, 150, 105, 0.28)",
    cohortLine: "rgba(109, 40, 217, 0.44)",
    cohortGlow: "rgba(109, 40, 217, 0.2)",
    cohortDot: "#6d28d9",
    cohortRim: "#7c3aed",
    specularTop: "rgba(255, 255, 255, 0.4)",
    specularBottom: "rgba(15, 23, 42, 0.1)",
    specularCrescent: "rgba(255, 255, 255, 0.28)",
    beamCore: "rgba(180, 83, 9, 0.14)",
    wakeColor: "rgba(15, 23, 42, 0.09)",
    vortexCore: "rgba(109, 40, 217, 0.2)",
    vortexRing: "rgba(109, 40, 217, 0.36)",
    vortexGlow: "rgba(109, 40, 217, 0.09)",
    shockwave: "rgba(109, 40, 217, 0.34)",
    coreRipple: "rgba(180, 83, 9, 0.3)",
    cursorGlow: "rgba(15, 23, 42, 0.036)",
    dustColor: "rgba(15, 23, 42, 0.1)",
    sweepCrescent: "rgba(255, 255, 255, 0.6)",
    sweepRim: "rgba(255, 255, 255, 0.88)",
    contactFlash: "rgba(255, 255, 255, 0.88)",
    ambientLink: "rgba(109, 40, 217, 0.36)",
    ambientDot: "rgba(109, 40, 217, 0.85)",
  },
};

const MORANDI_PALETTE = [
  "#64748b",
  "#7c6f82",
  "#6b8178",
  "#8a7968",
  "#63758c",
  "#8c6d73",
  "#6e7f6d",
  "#7b7485",
  "#5d7b85",
  "#877865",
  "#6e7588",
  "#7d806a",
] as const;

export interface AvatarCacheEntry {
  img: HTMLImageElement | null;
  loaded: boolean;
  failed: boolean;
  loading: boolean;
  color: string;
  initials: string;
}

export interface PhysicsBody {
  id: number;
  data: ContributorEntry;
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  r: number;
  baseR: number;
  mass: number;
  invMass: number;
  angle: number;
  omega: number;
  scale: number;
  scaleVel: number;
  alpha: number;
  state: "active" | "exiting";
  enteredPool: boolean;
  spawnDelay: number;
  hoverBoost: number;
  cohortGlow: number;
  searchGlow: number;
  dimAmount: number;
  seed: number;
  landed: boolean;
  beamLife: number;
  deform: number;
  deformVel: number;
  deformAngle: number;
  trailX: Float32Array;
  trailY: Float32Array;
  trailHead: number;
  trailCount: number;
}

export interface SparkParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  r: number;
  color: string;
}

export interface ShockwaveRing {
  x: number;
  y: number;
  r: number;
  maxR: number;
  life: number;
  maxLife: number;
  delay: number;
  secondary: boolean;
}

export interface CoreRipple {
  x: number;
  y: number;
  r: number;
  maxR: number;
  life: number;
  maxLife: number;
  isSecond: boolean;
}

export interface ContactFlash {
  active: boolean;
  x: number;
  y: number;
  nx: number;
  ny: number;
  age: number;
  duration: number;
  strength: number;
}

export interface DustMote {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  phase: number;
  baseAlpha: number;
}

export interface WakePoint {
  x: number;
  y: number;
  t: number;
  speed: number;
}

export interface PointerState {
  inside: boolean;
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  speed: number;
  down: boolean;
  downX: number;
  downY: number;
  downTime: number;
  movedDist: number;
  pointerId: number | null;
  pointerType: string;
  dragBody: PhysicsBody | null;
  dragOffsetX: number;
  dragOffsetY: number;
  hoverBody: PhysicsBody | null;
  trail: Array<{ x: number; y: number; t: number }>;
}

export interface BlackHoleState {
  active: boolean;
  holdingBlank: boolean;
  holdStart: number;
  x: number;
  y: number;
  charge: number;
}

export interface AmbientSparkState {
  active: boolean;
  bodyId: number | null;
  peerIds: number[];
  age: number;
  duration: number;
  linkDuration: number;
  cooldown: number;
}

export interface EngineCallbacks {
  onInteracted(): void;
  onTimelineProgress(tagIdx: number, isReplaying: boolean): void;
  onCardSync(focus: PhysicsBody | null, peerCount: number, interactive: boolean): void;
  onSearchCount(matchedCount: number): void;
}

const WALL_PAD = 8;
const SUBSTEPS = 4;
const POSITION_ITERS = 4;
const MAX_DT = 1 / 30;
const GRAVITY_BASE = 1180;
const RESTITUTION = 0.27;
const FRICTION = 0.25;
const SELF_RIGHT_K = 132;
const SELF_RIGHT_DAMP = 18.5;
const DEFORM_K = 260;
const DEFORM_C = 18;
const REPLAY_DURATION = 11.5;
const TRAIL_CAP = 5;
const MAX_CONTACT_FLASHES = 28;
const DUST_COUNT = 16;
const SWEEP_PERIOD = 5.5;
const SWEEP_DURATION = 2.2;
const COHORT_TAG_WINDOW = 3;

export function hashString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function getMorandiColor(login: string): string {
  return MORANDI_PALETTE[hashString(login) % MORANDI_PALETTE.length]!;
}

export function getInitials(login: string): string {
  const cleaned = String(login || "?").replace(/^[^a-zA-Z0-9]+/, "");
  if (!cleaned) return "?";
  const parts = cleaned.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

function normalizeAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function lerpAnglePi(current: number, target: number, factor: number): number {
  let diff = target - current;
  while (diff > Math.PI * 0.5) diff -= Math.PI;
  while (diff < -Math.PI * 0.5) diff += Math.PI;
  return current + diff * factor;
}

function getTierFocusRingColor(tier: ContributorTier, theme: PoolThemePalette): string {
  if (tier === "core") return theme.rimCoreLight;
  if (tier === "active") return theme.rimActiveLight;
  if (tier === "regular") return theme.rimRegularLight;
  return theme.rimHover;
}

export class ContributorsPoolEngine {
  dataset: ContributorsDataset;
  width = 760;
  height = 380;
  dpr = 1;
  themeMode: PoolThemeMode = "dark";
  prefersReducedMotion = false;
  zeroG = false;
  isReplaying = false;
  currentTagIndex = -1;
  replayElapsed = 0;
  simTime = 0;
  poolAvgSpeed = 0;
  searchQuery = "";
  timelineHighlightIds: Set<number> | null = null;
  private lastTimelineRangeKey = "";

  displayedContributors = 0;
  displayedPrs = 0;
  displayedCommits = 0;
  targetContributors = 0;
  targetPrs = 0;
  targetCommits = 0;

  readonly bodies: PhysicsBody[] = [];
  readonly bodyById = new Map<number, PhysicsBody>();
  readonly avatarCache = new Map<number, AvatarCacheEntry>();
  readonly sparks: SparkParticle[] = [];
  readonly shockwaves: ShockwaveRing[] = [];
  readonly coreRipples: CoreRipple[] = [];
  readonly wakeTrail: WakePoint[] = [];
  readonly dustMotes: DustMote[] = [];
  readonly contactFlashes: ContactFlash[] = [];
  readonly activeCohortPeerIds = new Set<number>();
  activeCohortPeers: PhysicsBody[] = [];
  activeCohortTargetId: number | null = null;
  selectedBody: PhysicsBody | null = null;
  selectedByTouch = false;

  readonly pointer: PointerState = {
    inside: false,
    x: 0,
    y: 0,
    prevX: 0,
    prevY: 0,
    vx: 0,
    vy: 0,
    speed: 0,
    down: false,
    downX: 0,
    downY: 0,
    downTime: 0,
    movedDist: 0,
    pointerId: null,
    pointerType: "mouse",
    dragBody: null,
    dragOffsetX: 0,
    dragOffsetY: 0,
    hoverBody: null,
    trail: [],
  };

  readonly blackHole: BlackHoleState = {
    active: false,
    holdingBlank: false,
    holdStart: 0,
    x: 0,
    y: 0,
    charge: 0,
  };

  readonly ambientSpark: AmbientSparkState = {
    active: false,
    bodyId: null,
    peerIds: [],
    age: 0,
    duration: 1.5,
    linkDuration: 0.9,
    cooldown: 2.2,
  };

  readonly cursorLight = { x: 0, y: 0, strength: 0 };
  readonly sweepState = { active: false, pos: 0, halfWidth: 160, env: 0 };

  private contributorsByTag: ContributorEntry[][] = [];
  private cumulativeWeight = new Float64Array(1);
  private weightSum = 1;
  private tagTriggerTime: number[] = [];
  private contributorWeightMap = new Map<number, number>();
  private sumWeightSq = 1;
  private avatarQueue: ContributorEntry[] = [];
  private activeAvatarLoads = 0;
  private spawnSequenceCounter = 0;
  private contactFlashCursor = 0;
  private spatialCells = new Map<number, PhysicsBody[]>();
  private maxRadius = 32;
  private readonly callbacks: EngineCallbacks;
  private readonly imageCtor: typeof Image | null;

  constructor(
    dataset: ContributorsDataset,
    callbacks: EngineCallbacks,
    imageCtor: typeof Image | null = typeof Image === "function" ? Image : null,
  ) {
    this.dataset = dataset;
    this.callbacks = callbacks;
    this.imageCtor = imageCtor;

    for (let i = 0; i < MAX_CONTACT_FLASHES; i++) {
      this.contactFlashes.push({
        active: false,
        x: 0,
        y: 0,
        nx: 0,
        ny: -1,
        age: 0,
        duration: 0.24,
        strength: 0,
      });
    }

    this.prepareDataset(dataset);
  }

  private prepareDataset(dataset: ContributorsDataset): void {
    this.dataset = dataset;
    const tags = dataset.tags;
    const contributors = dataset.contributors;
    const maxTagIndex = Math.max(0, tags.length - 1);

    this.contributorsByTag = Array.from({ length: tags.length }, () => []);
    for (const c of contributors) {
      const idx = Math.max(0, Math.min(maxTagIndex, c.firstTagIndex || 0));
      this.contributorsByTag[idx]!.push(c);
    }

    this.cumulativeWeight = new Float64Array(tags.length);
    let weightSum = 0;
    for (let i = 0; i < tags.length; i++) {
      weightSum += Math.max(1, tags[i]!.weight || 1);
      this.cumulativeWeight[i] = weightSum;
    }
    this.weightSum = Math.max(1, weightSum);

    const logMaxCommits = Math.log1p(Math.max(1, ...contributors.map((c) => c.contributions || 1)));
    this.contributorWeightMap.clear();
    let sumWeightSq = 0;

    for (const c of contributors) {
      let w = 0.86;
      const normLog = Math.log1p(c.contributions || 1) / logMaxCommits;
      if (c.tier === "core") {
        if (c.id === 1) {
          w = 1.84;
        } else if (c.id === 2) {
          w = 1.6;
        } else {
          w = 1.36 + Math.min(1, (c.contributions - 100) / 180) * 0.16;
        }
      } else if (c.tier === "active") {
        w = 1.16 + Math.min(1, (c.contributions - 20) / 80) * 0.16;
      } else if (c.tier === "regular") {
        w = 0.98 + Math.min(1, (c.contributions - 5) / 15) * 0.11;
      } else {
        w = 0.82 + normLog * 0.12;
      }
      this.contributorWeightMap.set(c.id, w);
      sumWeightSq += w * w;
    }
    this.sumWeightSq = Math.max(1, sumWeightSq);

    // Precompute smooth paced replay trigger times
    const rawDur: number[] = [];
    let totalRaw = 0;
    for (let i = 0; i < tags.length; i++) {
      const nc = this.contributorsByTag[i]!.length;
      const d = nc > 0 ? 0.2 + Math.min(0.42, nc * 0.045) : 0.05;
      rawDur.push(d);
      totalRaw += d;
    }
    this.tagTriggerTime = new Array(tags.length);
    let acc = 0;
    for (let i = 0; i < tags.length; i++) {
      this.tagTriggerTime[i] = (acc / Math.max(0.01, totalRaw)) * REPLAY_DURATION;
      acc += rawDur[i]!;
    }

    // Queue avatars prioritized by commits
    const ordered = [...contributors].sort((a, b) => b.contributions - a.contributions);
    for (const c of ordered) {
      if (!this.avatarCache.has(c.id)) {
        this.avatarCache.set(c.id, {
          img: null,
          loaded: false,
          failed: false,
          loading: false,
          color: getMorandiColor(c.login),
          initials: getInitials(c.login),
        });
        this.avatarQueue.push(c);
      }
    }
    this.pumpAvatarQueue();
  }

  private pumpAvatarQueue(): void {
    if (!this.imageCtor) return;
    while (this.activeAvatarLoads < 12 && this.avatarQueue.length > 0) {
      const c = this.avatarQueue.shift()!;
      const entry = this.avatarCache.get(c.id);
      if (!entry || entry.loaded || entry.failed || entry.loading) continue;
      entry.loading = true;
      this.activeAvatarLoads++;
      const img = new this.imageCtor();
      img.decoding = "async";
      img.referrerPolicy = "no-referrer";
      img.onload = () => {
        entry.img = img;
        entry.loaded = img.naturalWidth > 0;
        entry.loading = false;
        this.activeAvatarLoads = Math.max(0, this.activeAvatarLoads - 1);
        this.pumpAvatarQueue();
      };
      img.onerror = () => {
        entry.failed = true;
        entry.loading = false;
        this.activeAvatarLoads = Math.max(0, this.activeAvatarLoads - 1);
        this.pumpAvatarQueue();
      };
      img.src = c.avatar;
    }
  }

  updateDataset(nextDataset: ContributorsDataset): void {
    const wasAtEnd = this.currentTagIndex >= Math.max(0, this.dataset.tags.length - 1);
    this.prepareDataset(nextDataset);
    const maxIdx = Math.max(0, nextDataset.tags.length - 1);
    const nextIdx = wasAtEnd ? maxIdx : Math.min(this.currentTagIndex, maxIdx);
    this.syncPoolToTag(nextIdx, false);
  }

  computeRadius(c: ContributorEntry, w: number, h: number): number {
    const usableW = Math.max(240, w - WALL_PAD * 2);
    const usableH = Math.max(220, h - WALL_PAD * 2);
    const targetFillRatio = w < 460 ? 0.62 : 0.67;
    const packingEff = 0.77;
    const unitR = Math.sqrt(
      (usableW * usableH * targetFillRatio * packingEff) / (Math.PI * this.sumWeightSq),
    );
    const weight = this.contributorWeightMap.get(c.id) || 0.86;
    const minR = w < 460 ? 9.5 : 11.5;
    const maxR = Math.min(34, usableW * 0.088);
    return Math.max(minR, Math.min(maxR, unitR * weight));
  }

  resize(width: number, height: number, dpr: number): void {
    const prevW = this.width;
    const prevH = this.height;
    this.width = Math.max(240, Math.floor(width));
    this.height = Math.max(220, Math.floor(height));
    this.dpr = Math.min(dpr || 1, 2);

    this.maxRadius = 24;
    for (const b of this.bodies) {
      const nextR = this.computeRadius(b.data, this.width, this.height);
      b.r = nextR;
      b.baseR = nextR;
      b.mass = Math.max(1, nextR * nextR * 0.0085);
      b.invMass = 1 / b.mass;
      if (nextR > this.maxRadius) this.maxRadius = nextR;
      if (prevW > 0 && prevH > 0) {
        b.x = Math.max(
          WALL_PAD + nextR,
          Math.min(this.width - WALL_PAD - nextR, (b.x / prevW) * this.width),
        );
        b.y = Math.min(this.height - WALL_PAD - nextR, (b.y / prevH) * this.height);
      }
    }

    if (this.dustMotes.length === 0) {
      this.initDustMotes();
    } else {
      for (const m of this.dustMotes) {
        if (m.x > this.width) m.x = Math.random() * this.width;
        if (m.y > this.height) m.y = Math.random() * this.height;
      }
    }
  }

  private initDustMotes(): void {
    this.dustMotes.length = 0;
    for (let i = 0; i < DUST_COUNT; i++) {
      const s = hashString(`dust-${i}`);
      this.dustMotes.push({
        x: ((s % 997) / 997) * this.width,
        y: (((s >>> 10) % 991) / 991) * this.height,
        vx: (((s >>> 4) % 200) / 200 - 0.5) * 9,
        vy: -3.2 - (((s >>> 8) % 100) / 100) * 5.2,
        r: 0.9 + (((s >>> 14) % 100) / 100) * 1.15,
        phase: ((s >>> 2) % 628) / 100,
        baseAlpha: 0.35 + (((s >>> 16) % 100) / 100) * 0.55,
      });
    }
  }

  private createBody(c: ContributorEntry, staggerIdx: number): PhysicsBody {
    const r = this.computeRadius(c, this.width, this.height);
    if (r > this.maxRadius) this.maxRadius = r;
    const h = hashString(`${c.login}-${c.id}`);
    const laneCount = Math.max(5, Math.floor((this.width - 70) / 56));
    const lane = (this.spawnSequenceCounter++ + (h % laneCount)) % laneCount;
    const jitter = (((h >>> 8) % 100) / 100 - 0.5) * 34;
    const span = Math.max(60, this.width - (WALL_PAD + r) * 2 - 20);
    const spawnX = WALL_PAD + r + 10 + ((lane + 0.5) / laneCount) * span + jitter;
    const clampedX = Math.max(WALL_PAD + r + 4, Math.min(this.width - WALL_PAD - r - 4, spawnX));
    const spawnY = -r - 14 - staggerIdx * 18 - (h % 26);

    const mass = Math.max(1, r * r * 0.0085);
    const body: PhysicsBody = {
      id: c.id,
      data: c,
      x: clampedX,
      y: spawnY,
      prevX: clampedX,
      prevY: spawnY,
      vx: (((h >>> 16) % 100) / 100 - 0.5) * 54,
      vy: 42 + (h % 45),
      r,
      baseR: r,
      mass,
      invMass: 1 / mass,
      angle: (((h >>> 4) % 100) / 100 - 0.5) * 0.42,
      omega: (((h >>> 12) % 100) / 100 - 0.5) * 1.3,
      scale: 0.58,
      scaleVel: 6.2,
      alpha: 0,
      state: "active",
      enteredPool: false,
      spawnDelay: staggerIdx * 0.022,
      hoverBoost: 0,
      cohortGlow: 0,
      searchGlow: 0,
      dimAmount: 0,
      seed: h % 1000,
      landed: false,
      beamLife: c.tier === "core" ? 1.0 : 0,
      deform: 0,
      deformVel: 0,
      deformAngle: Math.PI * 0.5,
      trailX: new Float32Array(TRAIL_CAP),
      trailY: new Float32Array(TRAIL_CAP),
      trailHead: 0,
      trailCount: 0,
    };
    this.bodies.push(body);
    this.bodyById.set(c.id, body);
    return body;
  }

  private emitContactFlash(x: number, y: number, nx: number, ny: number, strength: number): void {
    if (this.prefersReducedMotion) return;
    const slot = this.contactFlashes[this.contactFlashCursor]!;
    this.contactFlashCursor = (this.contactFlashCursor + 1) % MAX_CONTACT_FLASHES;
    slot.active = true;
    slot.x = x;
    slot.y = y;
    slot.nx = nx;
    slot.ny = ny;
    slot.age = 0;
    slot.duration = 0.24;
    slot.strength = Math.min(1, strength);
  }

  private addImpactDeform(b: PhysicsBody, nx: number, ny: number, impact: number): void {
    if (this.prefersReducedMotion || impact < 95) return;
    const amp = Math.min(0.115, (impact - 95) / 1450);
    if (amp < 0.006) return;
    b.deformAngle = Math.atan2(ny, nx);
    b.deform = Math.max(-0.12, b.deform - amp);
    b.deformVel -= amp * 7.5;
  }

  private emitLandingSparks(x: number, y: number, tier: ContributorTier, count = 4): void {
    if (this.sparks.length > 72) return;
    const theme = POOL_THEMES[this.themeMode];
    const color =
      tier === "core"
        ? theme.rimCoreLight
        : tier === "active"
          ? theme.rimActiveLight
          : theme.rimRegularLight;
    for (let i = 0; i < count; i++) {
      const ang = -Math.PI * (0.14 + Math.random() * 0.72);
      const spd = 45 + Math.random() * 110;
      this.sparks.push({
        x: x + (Math.random() - 0.5) * 10,
        y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        life: 0.32 + Math.random() * 0.22,
        maxLife: 0.54,
        r: 1.15 + Math.random() * 1.4,
        color,
      });
    }
  }

  private emitCoreLandingRipple(x: number, y: number, baseR: number): void {
    this.coreRipples.push(
      { x, y, r: baseR * 0.85, maxR: baseR * 2.5, life: 0.52, maxLife: 0.52, isSecond: false },
      { x, y, r: baseR * 0.6, maxR: baseR * 3.1, life: 0.72, maxLife: 0.72, isSecond: true },
    );
    if (this.coreRipples.length > 24) {
      this.coreRipples.splice(0, this.coreRipples.length - 24);
    }
  }

  cancelAmbientSpark(): void {
    this.ambientSpark.active = false;
    this.ambientSpark.bodyId = null;
    this.ambientSpark.peerIds.length = 0;
    this.ambientSpark.age = 0;
  }

  private triggerAmbientSpark(activeList: PhysicsBody[]): void {
    if (activeList.length < 3) return;
    const candidates: PhysicsBody[] = [];
    for (const b of activeList) {
      if (b.enteredPool && b.alpha > 0.85 && b.id !== this.ambientSpark.bodyId) {
        candidates.push(b);
      }
    }
    if (candidates.length === 0) return;

    let totalWeight = 0;
    for (const c of candidates) {
      totalWeight += c.data.tier === "core" ? 2.4 : c.data.tier === "active" ? 1.5 : 1.0;
    }
    let pick = Math.random() * totalWeight;
    let chosen = candidates[0]!;
    for (const c of candidates) {
      pick -= c.data.tier === "core" ? 2.4 : c.data.tier === "active" ? 1.5 : 1.0;
      if (pick <= 0) {
        chosen = c;
        break;
      }
    }

    const targetTagIdx = chosen.data.firstTagIndex || 0;
    const peerCandidates: Array<{ id: number; dist: number }> = [];
    for (const other of activeList) {
      if (other.id === chosen.id || !other.enteredPool || other.alpha < 0.8) continue;
      if (Math.abs((other.data.firstTagIndex || 0) - targetTagIdx) <= COHORT_TAG_WINDOW) {
        const d = Math.hypot(other.x - chosen.x, other.y - chosen.y);
        if (d > chosen.r + other.r + 4 && d < 320) {
          peerCandidates.push({ id: other.id, dist: d });
        }
      }
    }
    peerCandidates.sort((a, b) => a.dist - b.dist);
    const peerCount = Math.min(peerCandidates.length, Math.random() < 0.55 ? 2 : 1);

    this.ambientSpark.active = true;
    this.ambientSpark.bodyId = chosen.id;
    this.ambientSpark.peerIds = peerCandidates.slice(0, peerCount).map((p) => p.id);
    this.ambientSpark.age = 0;
  }

  private computeTargetMetrics(tagIdx: number): void {
    const tags = this.dataset.tags;
    const maxTagIdx = Math.max(0, tags.length - 1);
    const tag = tags[tagIdx];
    if (!tag) return;
    this.targetContributors = tag.totalContributors;
    const ratio = (this.cumulativeWeight[tagIdx] ?? this.weightSum) / this.weightSum;
    this.targetPrs =
      tagIdx === maxTagIdx
        ? this.dataset.stats.prs
        : Math.max(0, Math.round(ratio * this.dataset.stats.prs));
    this.targetCommits =
      tagIdx === maxTagIdx
        ? this.dataset.stats.commits
        : Math.max(1, Math.round(ratio * this.dataset.stats.commits));
  }

  advanceReplayToTag(tagIdx: number): void {
    const maxTagIdx = Math.max(0, this.dataset.tags.length - 1);
    const targetIdx = Math.max(0, Math.min(maxTagIdx, tagIdx));
    let stagger = 0;
    for (let t = this.currentTagIndex + 1; t <= targetIdx; t++) {
      const list = this.contributorsByTag[t];
      if (!list) continue;
      for (const c of list) {
        const existing = this.bodyById.get(c.id);
        if (!existing) {
          this.createBody(c, stagger++);
        } else if (existing.state === "exiting") {
          existing.state = "active";
          existing.alpha = 1;
          existing.scale = 1;
          existing.scaleVel = 0;
          existing.trailCount = 0;
        }
      }
    }
    this.currentTagIndex = targetIdx;
    this.computeTargetMetrics(targetIdx);
    this.callbacks.onTimelineProgress(targetIdx, this.isReplaying);
  }

  syncPoolToTag(tagIdx: number, immediateMetrics = true): void {
    const maxTagIdx = Math.max(0, this.dataset.tags.length - 1);
    this.currentTagIndex = Math.max(0, Math.min(maxTagIdx, tagIdx));

    for (const c of this.dataset.contributors) {
      const shouldExist = (c.firstTagIndex || 0) <= this.currentTagIndex;
      const existing = this.bodyById.get(c.id);
      if (shouldExist) {
        if (!existing) {
          this.createBody(c, 0);
        } else if (existing.state === "exiting") {
          existing.state = "active";
          existing.alpha = Math.max(existing.alpha, 0.35);
          existing.scaleVel = 0;
          existing.trailCount = 0;
        }
      } else if (existing && existing.state !== "exiting") {
        existing.state = "exiting";
        existing.vy -= 55;
        if (this.pointer.dragBody === existing) this.pointer.dragBody = null;
        if (this.pointer.hoverBody === existing) this.pointer.hoverBody = null;
        if (this.selectedBody === existing) this.selectedBody = null;
      }
    }

    if (!this.selectedBody && !this.pointer.hoverBody) {
      this.updateCohortPeers(null);
      this.callbacks.onCardSync(null, 0, false);
    }
    this.computeTargetMetrics(this.currentTagIndex);
    if (immediateMetrics && !this.isReplaying) {
      this.displayedContributors = this.targetContributors;
      this.displayedPrs = this.targetPrs;
      this.displayedCommits = this.targetCommits;
    }
    this.callbacks.onTimelineProgress(this.currentTagIndex, this.isReplaying);
  }

  startReplay(): void {
    this.zeroG = false;
    this.blackHole.active = false;
    this.blackHole.holdingBlank = false;
    this.blackHole.charge = 0;

    this.bodies.length = 0;
    this.bodyById.clear();
    this.sparks.length = 0;
    this.shockwaves.length = 0;
    this.coreRipples.length = 0;
    for (const cf of this.contactFlashes) cf.active = false;
    this.cancelAmbientSpark();
    this.ambientSpark.cooldown = 2.2;
    this.pointer.dragBody = null;
    this.pointer.hoverBody = null;
    this.selectedBody = null;
    this.selectedByTouch = false;
    this.activeCohortTargetId = null;
    this.activeCohortPeers = [];
    this.activeCohortPeerIds.clear();
    this.callbacks.onCardSync(null, 0, false);

    this.spawnSequenceCounter = 0;
    this.currentTagIndex = -1;
    this.replayElapsed = 0;
    this.isReplaying = true;
    this.displayedContributors = 0;
    this.displayedPrs = 0;
    this.displayedCommits = 0;

    this.advanceReplayToTag(0);
  }

  togglePlayPause(): void {
    this.callbacks.onInteracted();
    if (this.isReplaying) {
      this.isReplaying = false;
      this.callbacks.onTimelineProgress(Math.max(0, this.currentTagIndex), false);
      return;
    }
    const maxTagIdx = Math.max(0, this.dataset.tags.length - 1);
    if (this.currentTagIndex >= maxTagIdx) {
      this.startReplay();
    } else {
      this.replayElapsed = this.tagTriggerTime[Math.max(0, this.currentTagIndex)] ?? 0;
      this.isReplaying = true;
      this.callbacks.onTimelineProgress(Math.max(0, this.currentTagIndex), true);
    }
  }

  toggleZeroG(): boolean {
    this.callbacks.onInteracted();
    this.zeroG = !this.zeroG;
    for (const b of this.bodies) {
      if (b.state !== "active") continue;
      if (this.zeroG) {
        const ang = Math.random() * Math.PI * 2;
        const spd = 28 + Math.random() * 72;
        b.vx += Math.cos(ang) * spd;
        b.vy += Math.sin(ang) * spd - 50;
        b.omega += (Math.random() - 0.5) * 1.4;
      } else {
        b.vy += 45;
      }
    }
    return this.zeroG;
  }

  shakePool(): void {
    this.callbacks.onInteracted();
    this.cancelAmbientSpark();
    for (const b of this.bodies) {
      if (b.state !== "active") continue;
      const distFromCenter = (b.x - this.width * 0.5) / Math.max(1, this.width * 0.5);
      const lift = 340 + Math.random() * 440;
      b.vx += (Math.random() - 0.5) * 420 + distFromCenter * 150;
      b.vy -= lift;
      b.omega += (Math.random() - 0.5) * 7.2;
      b.landed = false;
    }
    this.shockwaves.push({
      x: this.width * 0.5,
      y: this.height - 20,
      r: 20,
      maxR: Math.max(this.width, this.height) * 0.72,
      life: 0.45,
      maxLife: 0.45,
      delay: 0,
      secondary: false,
    });
  }

  setTimelineHighlightRange(startTagIdx: number, endTagIdx: number): ContributorEntry[] {
    const rangeKey = `${startTagIdx}:${endTagIdx}`;
    const matchedBodies: PhysicsBody[] = [];
    for (const b of this.bodies) {
      if (b.state !== "active") continue;
      if (b.data.firstTagIndex >= startTagIdx && b.data.firstTagIndex <= endTagIdx) {
        matchedBodies.push(b);
      }
    }
    const changed = rangeKey !== this.lastTimelineRangeKey;
    this.lastTimelineRangeKey = rangeKey;
    if (matchedBodies.length === 0) {
      this.timelineHighlightIds = null;
      return [];
    }
    const ids = new Set<number>();
    for (const b of matchedBodies) {
      ids.add(b.id);
      if (changed && !this.prefersReducedMotion) {
        b.vy -= 52 + Math.random() * 28;
      }
    }
    this.timelineHighlightIds = ids;
    matchedBodies.sort(
      (a, b) => b.data.prs - a.data.prs || b.data.contributions - a.data.contributions,
    );
    return matchedBodies.map((b) => b.data);
  }

  clearTimelineHighlight(): void {
    this.timelineHighlightIds = null;
    this.lastTimelineRangeKey = "";
  }

  setSearchQuery(raw: string): PhysicsBody[] {
    this.searchQuery = raw.trim().replace(/^@+/, "").toLowerCase();
    const matched: PhysicsBody[] = [];
    if (this.searchQuery) {
      const maxTagIdx = Math.max(0, this.dataset.tags.length - 1);
      if (this.currentTagIndex < maxTagIdx) {
        this.isReplaying = false;
        this.syncPoolToTag(maxTagIdx, true);
      }
      for (const b of this.bodies) {
        if (b.state !== "active") continue;
        if (b.data.login.toLowerCase().includes(this.searchQuery)) {
          matched.push(b);
          b.vy -= 115 + Math.random() * 55;
        }
      }
      if (matched.length === 1) {
        this.selectedBody = matched[0]!;
        this.selectedByTouch = false;
        this.updateCohortPeers(matched[0]!);
        this.callbacks.onCardSync(matched[0]!, this.activeCohortPeers.length, true);
      } else if (this.selectedBody && !matched.includes(this.selectedBody)) {
        this.selectedBody = null;
        this.updateCohortPeers(null);
        this.callbacks.onCardSync(null, 0, false);
      }
    } else if (this.selectedBody && !this.selectedByTouch) {
      this.selectedBody = null;
      this.updateCohortPeers(null);
      this.callbacks.onCardSync(null, 0, false);
    }
    this.callbacks.onSearchCount(matched.length);
    return matched;
  }

  clearLockedSelection(): void {
    this.selectedBody = null;
    this.selectedByTouch = false;
    if (!this.pointer.hoverBody) {
      this.updateCohortPeers(null);
      this.callbacks.onCardSync(null, 0, false);
    }
  }

  updateCohortPeers(target: PhysicsBody | null): void {
    if (!target || target.state !== "active" || this.pointer.dragBody || this.blackHole.active) {
      this.activeCohortTargetId = null;
      this.activeCohortPeers = [];
      this.activeCohortPeerIds.clear();
      return;
    }
    if (this.activeCohortTargetId === target.id) return;
    this.activeCohortTargetId = target.id;
    this.activeCohortPeers = [];
    this.activeCohortPeerIds.clear();

    const targetTagIdx = target.data.firstTagIndex || 0;
    const candidates: Array<{ body: PhysicsBody; tagDiff: number; dist: number }> = [];
    for (const b of this.bodies) {
      if (b.state !== "active" || b.id === target.id) continue;
      const diff = Math.abs((b.data.firstTagIndex || 0) - targetTagIdx);
      if (diff <= COHORT_TAG_WINDOW) {
        candidates.push({
          body: b,
          tagDiff: diff,
          dist: Math.hypot(b.x - target.x, b.y - target.y),
        });
      }
    }
    candidates.sort((a, b) => a.tagDiff - b.tagDiff || a.dist - b.dist);
    for (const item of candidates.slice(0, 8)) {
      this.activeCohortPeers.push(item.body);
      this.activeCohortPeerIds.add(item.body.id);
    }
  }

  hitTestBody(px: number, py: number, extraPad = 0): PhysicsBody | null {
    for (let i = this.bodies.length - 1; i >= 0; i--) {
      const b = this.bodies[i]!;
      if (b.state !== "active" || b.alpha < 0.25) continue;
      const dx = px - b.x;
      const dy = py - b.y;
      const hitR = b.r * b.scale + 2 + extraPad;
      if (dx * dx + dy * dy <= hitR * hitR) return b;
    }
    return null;
  }

  recordWakePoint(x: number, y: number, now: number, speed: number): void {
    if (speed < 85) return;
    const last = this.wakeTrail[this.wakeTrail.length - 1];
    if (last && Math.hypot(x - last.x, y - last.y) < 7) return;
    this.wakeTrail.push({ x, y, t: now, speed });
    if (this.wakeTrail.length > 22) this.wakeTrail.shift();
  }

  releaseBlackHole(): void {
    if (!this.blackHole.active) return;
    const power = 0.6 + this.blackHole.charge * 0.95;
    for (const b of this.bodies) {
      if (b.state !== "active") continue;
      const dx = b.x - this.blackHole.x;
      const dy = b.y - this.blackHole.y;
      const dist = Math.hypot(dx, dy) || 1;
      const nx = dx / dist;
      const ny = dy / dist;
      const falloff = Math.max(0.28, 1 - dist / (Math.max(this.width, this.height) * 0.85));
      const impulse = (520 + Math.random() * 340) * power * falloff;
      b.vx += nx * impulse + (Math.random() - 0.5) * 140;
      b.vy += ny * impulse - 170 * power * falloff;
      b.omega += (Math.random() - 0.5) * 8;
      b.landed = false;
    }

    const maxR = Math.max(this.width, this.height) * 0.72;
    this.shockwaves.push(
      {
        x: this.blackHole.x,
        y: this.blackHole.y,
        r: 16,
        maxR,
        life: 0.52,
        maxLife: 0.52,
        delay: 0,
        secondary: false,
      },
      {
        x: this.blackHole.x,
        y: this.blackHole.y,
        r: 12,
        maxR: maxR * 0.82,
        life: 0.44,
        maxLife: 0.44,
        delay: 0.09,
        secondary: true,
      },
    );
    this.blackHole.active = false;
    this.blackHole.holdingBlank = false;
    this.blackHole.charge = 0;
  }

  step(dt: number, now: number): void {
    this.simTime += dt;

    // Advance replay timeline
    const maxTagIdx = Math.max(0, this.dataset.tags.length - 1);
    if (this.isReplaying) {
      this.replayElapsed += dt;
      let nextIdx = this.currentTagIndex;
      while (
        nextIdx < maxTagIdx &&
        this.replayElapsed >= (this.tagTriggerTime[nextIdx + 1] ?? REPLAY_DURATION)
      ) {
        nextIdx++;
      }
      if (nextIdx > this.currentTagIndex) {
        this.advanceReplayToTag(nextIdx);
      }
      if (this.currentTagIndex >= maxTagIdx) {
        this.isReplaying = false;
        this.callbacks.onTimelineProgress(maxTagIdx, false);
      }
    }

    // Smoothly roll header inline metrics during replay; snap immediately during manual scrub
    if (this.isReplaying) {
      const rollRate = Math.min(1, dt * 7.5);
      this.displayedContributors +=
        (this.targetContributors - this.displayedContributors) * rollRate;
      this.displayedPrs += (this.targetPrs - this.displayedPrs) * rollRate;
      this.displayedCommits += (this.targetCommits - this.displayedCommits) * rollRate;
      if (Math.abs(this.targetContributors - this.displayedContributors) < 0.35) {
        this.displayedContributors = this.targetContributors;
      }
      if (Math.abs(this.targetPrs - this.displayedPrs) < 0.8) {
        this.displayedPrs = this.targetPrs;
      }
      if (Math.abs(this.targetCommits - this.displayedCommits) < 1.5) {
        this.displayedCommits = this.targetCommits;
      }
    } else {
      this.displayedContributors = this.targetContributors;
      this.displayedPrs = this.targetPrs;
      this.displayedCommits = this.targetCommits;
    }

    // Arm blank-canvas hold -> Black Hole Vortex after 260ms
    if (
      this.blackHole.holdingBlank &&
      !this.blackHole.active &&
      this.pointer.down &&
      !this.pointer.dragBody
    ) {
      if (now - this.blackHole.holdStart >= 260) {
        this.blackHole.active = true;
        this.blackHole.charge = 0;
        this.callbacks.onInteracted();
        this.updateCohortPeers(null);
        this.callbacks.onCardSync(null, 0, false);
      }
    }
    if (this.blackHole.active) {
      this.blackHole.charge = Math.min(1, this.blackHole.charge + dt * 1.15);
    }

    // Update cursor-reactive showcase specular light
    const wantCursorLight =
      this.pointer.inside && this.pointer.pointerType !== "touch" && !this.blackHole.active ? 1 : 0;
    if (wantCursorLight) {
      if (this.cursorLight.strength < 0.02) {
        this.cursorLight.x = this.pointer.x;
        this.cursorLight.y = this.pointer.y;
      } else {
        const lk = Math.min(1, dt * 16);
        this.cursorLight.x += (this.pointer.x - this.cursorLight.x) * lk;
        this.cursorLight.y += (this.pointer.y - this.cursorLight.y) * lk;
      }
    }
    this.cursorLight.strength +=
      (wantCursorLight - this.cursorLight.strength) * Math.min(1, dt * 6.5);

    // Periodic 45° silk specular sweep every 5.5s
    if (!this.prefersReducedMotion && this.simTime > 1.2) {
      const cycleT = (this.simTime - 1.2) % SWEEP_PERIOD;
      if (cycleT <= SWEEP_DURATION) {
        const sp = cycleT / SWEEP_DURATION;
        const eased = sp < 0.5 ? 2 * sp * sp : 1 - Math.pow(-2 * sp + 2, 2) / 2;
        const maxProj = this.width + this.height * 0.65;
        this.sweepState.active = true;
        this.sweepState.pos = -150 + eased * (maxProj + 300);
        this.sweepState.halfWidth = Math.max(120, Math.min(200, this.width * 0.2));
        this.sweepState.env = Math.sin(sp * Math.PI);
      } else {
        this.sweepState.active = false;
        this.sweepState.env = 0;
      }
    } else {
      this.sweepState.active = false;
      this.sweepState.env = 0;
    }

    // Drift background dust motes
    if (!this.prefersReducedMotion) {
      for (const m of this.dustMotes) {
        m.x += (m.vx + Math.sin(this.simTime * 0.5 + m.phase) * 3.2) * dt;
        m.y += m.vy * dt;
        if (m.y < -8) {
          m.y = this.height + 8;
          m.x = Math.random() * this.width;
        }
        if (m.x < -8) m.x = this.width + 8;
        if (m.x > this.width + 8) m.x = -8;
      }
    }

    // Step physics
    this.stepPhysics(dt, now);
  }

  private stepPhysics(dt: number, now: number): void {
    const subDt = dt / SUBSTEPS;
    const gravityScale = Math.min(1, Math.max(0.74, this.height / 500));
    const gravity = this.zeroG ? 0 : GRAVITY_BASE * gravityScale;
    const linearDrag = this.zeroG ? Math.pow(0.992, 60 * subDt) : Math.pow(0.997, 60 * subDt);
    const angularDrag = this.zeroG ? Math.pow(0.988, 60 * subDt) : Math.pow(0.96, 60 * subDt);

    // Pointer velocity estimate
    const pDx = this.pointer.x - this.pointer.prevX;
    const pDy = this.pointer.y - this.pointer.prevY;
    const instVx = pDx / Math.max(0.001, dt);
    const instVy = pDy / Math.max(0.001, dt);
    this.pointer.vx = this.pointer.vx * 0.45 + instVx * 0.55;
    this.pointer.vy = this.pointer.vy * 0.45 + instVy * 0.55;
    this.pointer.speed = Math.hypot(this.pointer.vx, this.pointer.vy);
    this.pointer.prevX = this.pointer.x;
    this.pointer.prevY = this.pointer.y;

    const focusTarget = this.pointer.hoverBody || this.selectedBody;
    const hasSearch = this.searchQuery.length > 0;
    const hasCohortFocus = focusTarget !== null && !this.pointer.dragBody && !this.blackHole.active;
    const hasTimelineFocus =
      !hasSearch &&
      !hasCohortFocus &&
      this.timelineHighlightIds !== null &&
      this.timelineHighlightIds.size > 0;

    const activeList: PhysicsBody[] = [];

    for (let i = this.bodies.length - 1; i >= 0; i--) {
      const b = this.bodies[i]!;
      if (b.state === "exiting") {
        b.alpha -= dt * 3.8;
        b.scale = Math.max(0.2, b.scale - dt * 2.2);
        b.y += b.vy * dt;
        b.vy -= 180 * dt;
        if (b.alpha <= 0.02) {
          this.bodyById.delete(b.id);
          this.bodies.splice(i, 1);
        }
        continue;
      }

      if (b.spawnDelay > 0) {
        b.spawnDelay -= dt;
        continue;
      }

      b.alpha = Math.min(1, b.alpha + dt * 5.6);
      if (this.prefersReducedMotion) {
        b.scale = 1;
        b.scaleVel = 0;
      } else if (Math.abs(1 - b.scale) > 0.0008 || Math.abs(b.scaleVel) > 0.004) {
        const sAcc = (1 - b.scale) * 265 - b.scaleVel * 17.5;
        b.scaleVel += sAcc * dt;
        b.scale = Math.max(0.45, Math.min(1.08, b.scale + b.scaleVel * dt));
      } else {
        b.scale = 1;
        b.scaleVel = 0;
      }
      if (b.beamLife > 0) b.beamLife = Math.max(0, b.beamLife - dt * 1.1);

      const isFocusOrDrag = b === focusTarget || b === this.pointer.dragBody;
      const isSearchMatch = hasSearch && b.data.login.toLowerCase().includes(this.searchQuery);
      const isTimelineMatch = hasTimelineFocus && this.timelineHighlightIds!.has(b.id);
      const isCohortPeer = hasCohortFocus && this.activeCohortPeerIds.has(b.id);

      const targetHover = isFocusOrDrag ? 1 : 0;
      const targetCohort = isCohortPeer ? 1 : 0;
      const targetSearch = isSearchMatch || isTimelineMatch ? 1 : 0;

      let targetDim = 0;
      if (hasSearch) {
        targetDim = isSearchMatch || isFocusOrDrag ? 0 : 1;
      } else if (hasTimelineFocus) {
        targetDim = isTimelineMatch || isFocusOrDrag ? 0 : 0.78;
      } else if (hasCohortFocus) {
        targetDim = isFocusOrDrag || isCohortPeer ? 0 : 0.72;
      }

      const rate = Math.min(1, dt * 12);
      b.hoverBoost += (targetHover - b.hoverBoost) * rate;
      b.cohortGlow += (targetCohort - b.cohortGlow) * rate;
      b.searchGlow += (targetSearch - b.searchGlow) * rate;
      b.dimAmount += (targetDim - b.dimAmount) * rate;

      activeList.push(b);
    }

    // Update transient effects
    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const s = this.sparks[i]!;
      s.life -= dt;
      if (s.life <= 0) {
        this.sparks.splice(i, 1);
      } else {
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        s.vy += 280 * dt;
      }
    }

    for (let i = this.shockwaves.length - 1; i >= 0; i--) {
      const sw = this.shockwaves[i]!;
      if (sw.delay > 0) {
        sw.delay = Math.max(0, sw.delay - dt);
        continue;
      }
      sw.life -= dt;
      if (sw.life <= 0) {
        this.shockwaves.splice(i, 1);
      } else {
        const p = 1 - sw.life / sw.maxLife;
        sw.r = 16 + (sw.maxR - 16) * (1 - Math.pow(1 - p, 2.8));
      }
    }

    for (let i = this.coreRipples.length - 1; i >= 0; i--) {
      const cr = this.coreRipples[i]!;
      cr.life -= dt;
      if (cr.life <= 0) {
        this.coreRipples.splice(i, 1);
      } else {
        const p = 1 - cr.life / cr.maxLife;
        cr.r = cr.maxR * (0.28 + 0.72 * (1 - Math.pow(1 - p, 2.5)));
      }
    }

    for (const cf of this.contactFlashes) {
      if (!cf.active) continue;
      cf.age += dt;
      if (cf.age >= cf.duration) cf.active = false;
    }

    // Prune wake trail (>300ms)
    while (this.wakeTrail.length > 0 && now - this.wakeTrail[0]!.t > 300) {
      this.wakeTrail.shift();
    }

    const n = activeList.length;
    if (n === 0) {
      this.poolAvgSpeed = 0;
      return;
    }

    // Cursor brush marble-flick interaction
    if (
      this.pointer.inside &&
      !this.pointer.dragBody &&
      !this.blackHole.active &&
      this.pointer.speed > 28
    ) {
      const brushReach = 28;
      const capSpeed = Math.min(this.pointer.speed, 1450);
      const dirX = this.pointer.vx / this.pointer.speed;
      const dirY = this.pointer.vy / this.pointer.speed;

      for (let i = 0; i < n; i++) {
        const b = activeList[i]!;
        const dx = b.x - this.pointer.x;
        const dy = b.y - this.pointer.y;
        const maxDist = b.r + brushReach;
        const distSq = dx * dx + dy * dy;
        if (distSq < maxDist * maxDist) {
          const dist = Math.sqrt(distSq) || 1;
          const falloff = 1 - dist / maxDist;
          const pushMag = capSpeed * falloff * 0.42 * dt * 60;
          const rx = dx / dist;
          const ry = dy / dist;
          b.vx += (dirX * 0.74 + rx * 0.26) * pushMag * 0.28;
          b.vy += (dirY * 0.74 + ry * 0.26) * pushMag * 0.28;
          b.omega += (rx * dirY - ry * dirX) * falloff * 0.95;
          this.callbacks.onInteracted();
        }
      }
    }

    const leftBound = WALL_PAD;
    const rightBound = this.width - WALL_PAD;
    const topBound = WALL_PAD;
    const bottomBound = this.height - WALL_PAD;

    for (let step = 0; step < SUBSTEPS; step++) {
      for (let i = 0; i < n; i++) {
        const b = activeList[i]!;
        b.prevX = b.x;
        b.prevY = b.y;

        if (b === this.pointer.dragBody) {
          const tx = Math.max(
            leftBound + b.r,
            Math.min(rightBound - b.r, this.pointer.x + this.pointer.dragOffsetX),
          );
          const ty = Math.max(
            topBound + b.r,
            Math.min(bottomBound - b.r, this.pointer.y + this.pointer.dragOffsetY),
          );
          const snap = 1 - Math.exp(-56 * subDt);
          const nx = b.x + (tx - b.x) * snap;
          const ny = b.y + (ty - b.y) * snap;
          const instBVx = (nx - b.x) / subDt;
          const instBVy = (ny - b.y) / subDt;
          b.vx += (instBVx - b.vx) * 0.45;
          b.vy += (instBVy - b.vy) * 0.45;
          const spd = Math.hypot(b.vx, b.vy);
          if (spd > 2100) {
            b.vx = (b.vx / spd) * 2100;
            b.vy = (b.vy / spd) * 2100;
          }
          b.x = nx;
          b.y = ny;
          b.angle = normalizeAngle(b.angle);
          b.omega += (-b.angle * 95 - b.omega * 16) * subDt;
          b.angle = normalizeAngle(b.angle + b.omega * subDt);
          b.enteredPool = true;
          continue;
        }

        if (this.blackHole.active) {
          const dx = this.blackHole.x - b.x;
          const dy = this.blackHole.y - b.y;
          const dist = Math.hypot(dx, dy) || 1;
          const nx = dx / dist;
          const ny = dy / dist;
          const strength = 2200 + 1350 * this.blackHole.charge;
          const falloff = 1 / Math.pow(Math.max(dist, 56) / 145, 0.62);
          const accel = Math.min(3900, strength * falloff);
          const innerSoft = Math.min(1, dist / (b.r + 36));
          b.vx += nx * accel * innerSoft * subDt;
          b.vy += ny * accel * innerSoft * subDt;
          const swirl = accel * 0.22 * innerSoft;
          b.vx += -ny * swirl * subDt;
          b.vy += nx * swirl * subDt;
          const vortexDamp = dist < 130 ? Math.pow(0.955, 60 * subDt) : Math.pow(0.985, 60 * subDt);
          b.vx *= vortexDamp;
          b.vy *= vortexDamp;
          b.omega += 1.0 * subDt;
        } else if (this.zeroG) {
          const t = this.simTime * 0.65 + b.seed * 0.037;
          b.vx += Math.cos(t + b.y * 0.004) * 16 * subDt;
          b.vy += Math.sin(t * 0.9 + b.x * 0.004) * 16 * subDt;
        } else {
          b.vy += gravity * subDt;
        }

        b.vx *= linearDrag;
        b.vy *= linearDrag;
        b.omega *= angularDrag;

        // Roly-Poly Self-Righting Spring-Damper Torque
        b.angle = normalizeAngle(b.angle);
        if (!this.blackHole.active && b.enteredPool) {
          const spd = Math.hypot(b.vx, b.vy);
          const speedThreshold = this.zeroG ? 180 : 250;
          if (spd < speedThreshold) {
            const rawCalm = 1 - spd / speedThreshold;
            const smoothCalm = rawCalm * rawCalm * (3 - 2 * rawCalm);
            const strengthScale = this.zeroG ? 0.3 : 1.0;
            const kEff = SELF_RIGHT_K * smoothCalm * strengthScale;
            const dEff = SELF_RIGHT_DAMP * smoothCalm * strengthScale;
            let torque = -b.angle * kEff - b.omega * dEff;
            if (Math.abs(b.angle) > Math.PI - 0.12 && Math.abs(b.omega) < 0.25) {
              torque += (b.seed & 1 ? 1 : -1) * 28 * smoothCalm;
            }
            b.omega += torque * subDt;
          }
        }

        b.x += b.vx * subDt;
        b.y += b.vy * subDt;
        b.angle = normalizeAngle(b.angle + b.omega * subDt);

        if (!b.enteredPool && b.y >= topBound + b.r) {
          b.enteredPool = true;
        }
      }

      // Spatial hash grid for O(N) circle-circle collisions
      const cellSize = Math.max(30, this.maxRadius * 2.15);
      for (let iter = 0; iter < POSITION_ITERS; iter++) {
        this.spatialCells.clear();

        for (let i = 0; i < n; i++) {
          const b = activeList[i]!;
          const cx = Math.floor(b.x / cellSize);
          const cy = Math.floor(b.y / cellSize);
          const key = ((cx + 512) << 12) | (cy + 512);
          let bucket = this.spatialCells.get(key);
          if (!bucket) {
            bucket = [];
            this.spatialCells.set(key, bucket);
          }
          bucket.push(b);
        }

        for (let i = 0; i < n; i++) {
          const a = activeList[i]!;
          const cx = Math.floor(a.x / cellSize);
          const cy = Math.floor(a.y / cellSize);

          for (let ox = -1; ox <= 1; ox++) {
            for (let oy = -1; oy <= 1; oy++) {
              const bucket = this.spatialCells.get(((cx + ox + 512) << 12) | (cy + oy + 512));
              if (!bucket) continue;

              for (let j = 0; j < bucket.length; j++) {
                const b = bucket[j]!;
                if (b.id <= a.id) continue;

                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const minDist = a.r + b.r + 1.2;
                const distSq = dx * dx + dy * dy;
                if (distSq >= minDist * minDist) continue;

                let dist = Math.sqrt(distSq);
                let nx: number;
                let ny: number;
                if (dist < 0.0001) {
                  const ang = ((a.id * 73 + b.id * 37) % 360) * (Math.PI / 180);
                  nx = Math.cos(ang);
                  ny = Math.sin(ang);
                  dist = 0.0001;
                } else {
                  nx = dx / dist;
                  ny = dy / dist;
                }

                const overlap = minDist - dist;
                const invA = a === this.pointer.dragBody ? 0 : a.invMass;
                const invB = b === this.pointer.dragBody ? 0 : b.invMass;
                const invSum = invA + invB;
                if (invSum <= 0) continue;

                const relax = this.zeroG ? 0.92 : 0.85;
                const corr = (overlap / invSum) * relax;
                a.x -= nx * corr * invA;
                a.y -= ny * corr * invA;
                b.x += nx * corr * invB;
                b.y += ny * corr * invB;

                if (iter === 0) {
                  const rvx = b.vx - a.vx;
                  const rvy = b.vy - a.vy;
                  const vn = rvx * nx + rvy * ny;
                  const tx = -ny;
                  const ty = nx;
                  const vt = rvx * tx + rvy * ty;

                  if (Math.abs(vt) > 14) {
                    const spinKick = vt * 0.013;
                    a.omega += spinKick / Math.max(12, a.r);
                    b.omega += spinKick / Math.max(12, b.r);
                  }

                  if (vn < -10) {
                    const jn = (-(1 + RESTITUTION) * vn) / invSum;
                    a.vx -= nx * jn * invA;
                    a.vy -= ny * jn * invA;
                    b.vx += nx * jn * invB;
                    b.vy += ny * jn * invB;

                    const jt = Math.max(-jn * FRICTION, Math.min(jn * FRICTION, -vt / invSum));
                    a.vx -= tx * jt * invA * 0.35;
                    a.vy -= ty * jt * invA * 0.35;
                    b.vx += tx * jt * invB * 0.35;
                    b.vy += ty * jt * invB * 0.35;

                    const impactSpeed = -vn;
                    if (impactSpeed > 135) {
                      this.addImpactDeform(a, nx, ny, impactSpeed * 0.72);
                      this.addImpactDeform(b, nx, ny, impactSpeed * 0.72);
                      if (impactSpeed > 180) {
                        this.emitContactFlash(
                          a.x + nx * a.r,
                          a.y + ny * a.r,
                          nx,
                          ny,
                          Math.min(1, (impactSpeed - 165) / 520),
                        );
                      }
                    }

                    if (!a.landed && b.landed && Math.abs(vn) > 150) {
                      a.landed = true;
                      if (a.data.tier === "core") {
                        this.emitLandingSparks(a.x, a.y + a.r * 0.6, a.data.tier, 5);
                        this.emitCoreLandingRipple(a.x, a.y, a.r);
                      } else if (a.data.tier === "active") {
                        this.emitLandingSparks(a.x, a.y + a.r * 0.6, a.data.tier, 3);
                      }
                    }
                  }
                }
              }
            }
          }
        }

        // Wall constraints
        for (let i = 0; i < n; i++) {
          const b = activeList[i]!;
          if (b === this.pointer.dragBody) continue;

          if (b.x - b.r < leftBound) {
            b.x = leftBound + b.r;
            if (b.vx < 0) {
              const wallImpact = -b.vx;
              if (wallImpact > 140) {
                this.addImpactDeform(b, 1, 0, wallImpact);
                if (wallImpact > 200)
                  this.emitContactFlash(
                    leftBound,
                    b.y,
                    1,
                    0,
                    Math.min(1, (wallImpact - 180) / 520),
                  );
              }
              b.vx = -b.vx * RESTITUTION;
              b.omega += (b.vy / Math.max(12, b.r)) * 0.14;
            }
          } else if (b.x + b.r > rightBound) {
            b.x = rightBound - b.r;
            if (b.vx > 0) {
              const wallImpact = b.vx;
              if (wallImpact > 140) {
                this.addImpactDeform(b, 1, 0, wallImpact);
                if (wallImpact > 200)
                  this.emitContactFlash(
                    rightBound,
                    b.y,
                    -1,
                    0,
                    Math.min(1, (wallImpact - 180) / 520),
                  );
              }
              b.vx = -b.vx * RESTITUTION;
              b.omega -= (b.vy / Math.max(12, b.r)) * 0.14;
            }
          }

          if (b.y + b.r > bottomBound) {
            b.y = bottomBound - b.r;
            if (b.vy > 0) {
              const floorImpact = b.vy;
              if (!b.landed && floorImpact > 140) {
                b.landed = true;
                if (b.data.tier === "core") {
                  this.emitLandingSparks(b.x, bottomBound - 2, b.data.tier, 6);
                  this.emitCoreLandingRipple(b.x, b.y, b.r);
                } else if (b.data.tier === "active") {
                  this.emitLandingSparks(b.x, bottomBound - 2, b.data.tier, 3);
                }
              }
              if (floorImpact > 125) {
                this.addImpactDeform(b, 0, 1, floorImpact);
                if (floorImpact > 210)
                  this.emitContactFlash(
                    b.x,
                    bottomBound,
                    0,
                    -1,
                    Math.min(1, (floorImpact - 190) / 520),
                  );
              }
              b.vy = -b.vy * RESTITUTION;
              b.vx *= 0.85;
              b.omega += (b.vx / Math.max(14, b.r)) * 0.14;
            }
          }

          if (b.enteredPool && b.y - b.r < topBound) {
            b.y = topBound + b.r;
            if (b.vy < 0) {
              const ceilImpact = -b.vy;
              if (ceilImpact > 160) this.addImpactDeform(b, 0, 1, ceilImpact);
              b.vy = -b.vy * RESTITUTION;
            }
          }
        }
      }

      // Sleep clamp & final upright lock
      for (let i = 0; i < n; i++) {
        const b = activeList[i]!;
        if (b === this.pointer.dragBody) continue;
        if (!this.zeroG && !this.blackHole.active) {
          const speed = Math.hypot(b.vx, b.vy);
          if (speed < 9 && b.enteredPool) {
            b.vx *= 0.78;
            b.vy *= 0.78;
          }
          if (speed < 1.2 && b.enteredPool) {
            b.vx = 0;
            b.vy = 0;
          }
          if (speed < 10 && Math.abs(b.angle) < 0.008 && Math.abs(b.omega) < 0.04) {
            b.angle = 0;
            b.omega = 0;
          }
        }
      }
    }

    // Post-step: Squash & Stretch spring, motion trail ring buffer, calm avgSpeed
    let speedSum = 0;
    for (let i = 0; i < n; i++) {
      const b = activeList[i]!;
      const spd = Math.hypot(b.vx, b.vy);
      speedSum += spd;

      if (this.prefersReducedMotion) {
        b.deform = 0;
        b.deformVel = 0;
        b.trailCount = 0;
      } else {
        const flightTarget =
          spd > 160 && b !== this.pointer.dragBody
            ? Math.min(0.068, ((spd - 160) / 1450) * 0.068)
            : 0;
        if (flightTarget > 0.004) {
          b.deformAngle = lerpAnglePi(b.deformAngle, Math.atan2(b.vy, b.vx), Math.min(1, dt * 16));
        }
        const dAcc = (flightTarget - b.deform) * DEFORM_K - b.deformVel * DEFORM_C;
        b.deformVel += dAcc * dt;
        b.deform = Math.max(-0.12, Math.min(0.075, b.deform + b.deformVel * dt));
        if (flightTarget === 0 && Math.abs(b.deform) < 0.0008 && Math.abs(b.deformVel) < 0.008) {
          b.deform = 0;
          b.deformVel = 0;
        }

        if (spd > 280 && b.enteredPool && b !== this.pointer.dragBody) {
          b.trailX[b.trailHead] = b.x;
          b.trailY[b.trailHead] = b.y;
          b.trailHead = (b.trailHead + 1) % TRAIL_CAP;
          if (b.trailCount < TRAIL_CAP) b.trailCount++;
        } else if (b.trailCount > 0) {
          b.trailCount--;
        }
      }
    }
    this.poolAvgSpeed = speedSum / n;

    // Ambient resting community pulse (~2.8s cadence when calm & idle)
    const isCalmIdle =
      !this.prefersReducedMotion &&
      !this.isReplaying &&
      !this.zeroG &&
      !this.blackHole.active &&
      !this.pointer.dragBody &&
      !this.pointer.hoverBody &&
      !this.selectedBody &&
      !this.searchQuery &&
      this.poolAvgSpeed < 16 &&
      n >= 4;

    if (this.ambientSpark.active) {
      if (!isCalmIdle) {
        this.cancelAmbientSpark();
        this.ambientSpark.cooldown = 1.6;
      } else {
        this.ambientSpark.age += dt;
        if (this.ambientSpark.age >= this.ambientSpark.duration) {
          this.cancelAmbientSpark();
          this.ambientSpark.cooldown = 2.4 + Math.random() * 1.0;
        }
      }
    } else if (isCalmIdle) {
      this.ambientSpark.cooldown -= dt;
      if (this.ambientSpark.cooldown <= 0) {
        this.triggerAmbientSpark(activeList);
      }
    } else {
      this.ambientSpark.cooldown = Math.max(this.ambientSpark.cooldown, 1.3);
    }
  }

  render(ctx: CanvasRenderingContext2D, now: number, subtitleText: string): void {
    const theme = POOL_THEMES[this.themeMode];
    ctx.clearRect(0, 0, this.width, this.height);

    // 1. Background soft spotlight + dot matrix
    const spot = ctx.createRadialGradient(
      this.width * 0.5,
      -this.height * 0.1,
      20,
      this.width * 0.5,
      this.height * 0.2,
      Math.max(this.width, this.height) * 0.8,
    );
    spot.addColorStop(0, theme.bgSpotTop);
    spot.addColorStop(0.5, theme.bgSpotMid);
    spot.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = spot;
    ctx.fillRect(0, 0, this.width, this.height);

    ctx.fillStyle = theme.dotGrid;
    const step = 28;
    for (let x = step * 0.5; x < this.width; x += step) {
      for (let y = step * 0.5; y < this.height; y += step) {
        ctx.fillRect(x, y, 1.2, 1.2);
      }
    }

    // 2. Central version watermark
    const tag = this.dataset.tags[Math.max(0, this.currentTagIndex)];
    if (tag) {
      const tagSize = Math.max(38, Math.min(76, Math.round(this.width * 0.088)));
      const cy = this.height * 0.34;
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.font = `700 ${tagSize}px ui-monospace, "SF Mono", Menlo, monospace`;
      ctx.fillStyle = theme.watermarkTag;
      ctx.fillText(tag.name, this.width * 0.5, cy);

      const subSize = Math.max(10, Math.min(11.5, Math.round(this.width * 0.015)));
      ctx.font = `600 ${subSize}px ui-monospace, "SF Mono", Menlo, monospace`;
      ctx.fillStyle = theme.watermarkSub;
      ctx.fillText(subtitleText, this.width * 0.5, cy + tagSize * 0.56);
      ctx.restore();
    }

    // 3. Ambient depth dust motes
    if (!this.prefersReducedMotion && this.dustMotes.length > 0) {
      ctx.save();
      ctx.fillStyle = theme.dustColor;
      for (const m of this.dustMotes) {
        const twinkle = 0.55 + 0.45 * Math.sin(this.simTime * 0.85 + m.phase);
        ctx.globalAlpha = m.baseAlpha * twinkle;
        ctx.beginPath();
        ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 4. Cursor ambient pool illumination
    if (this.cursorLight.strength > 0.01) {
      ctx.save();
      ctx.globalAlpha = this.cursorLight.strength;
      const g = ctx.createRadialGradient(
        this.cursorLight.x,
        this.cursorLight.y,
        0,
        this.cursorLight.x,
        this.cursorLight.y,
        240,
      );
      g.addColorStop(0, theme.cursorGlow);
      g.addColorStop(1, "rgba(0, 0, 0, 0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(this.cursorLight.x, this.cursorLight.y, 240, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 5. Core arrival beams + landing ripples + shockwaves + wake
    for (const b of this.bodies) {
      if (b.beamLife <= 0 || b.state !== "active") continue;
      ctx.save();
      const grad = ctx.createLinearGradient(b.x, 0, b.x, Math.max(b.y, 60));
      grad.addColorStop(0, "rgba(0,0,0,0)");
      grad.addColorStop(0.55, theme.beamCore);
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.globalAlpha = b.beamLife * 0.9;
      ctx.fillStyle = grad;
      const bw = b.r * 1.15;
      ctx.fillRect(b.x - bw * 0.5, 0, bw, Math.max(0, b.y));
      ctx.restore();
    }

    if (this.coreRipples.length > 0) {
      ctx.save();
      for (const cr of this.coreRipples) {
        const a = Math.max(0, cr.life / cr.maxLife);
        ctx.globalAlpha = a * (cr.isSecond ? 0.52 : 0.78);
        ctx.strokeStyle = theme.coreRipple;
        ctx.lineWidth = cr.isSecond ? 1.1 : 1.7;
        ctx.beginPath();
        ctx.arc(cr.x, cr.y, cr.r, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (this.shockwaves.length > 0) {
      ctx.save();
      for (const sw of this.shockwaves) {
        if (sw.delay > 0) continue;
        const a = Math.max(0, sw.life / sw.maxLife);
        ctx.globalAlpha = a * (sw.secondary ? 0.52 : 0.85);
        ctx.strokeStyle = theme.shockwave;
        ctx.lineWidth = (sw.secondary ? 0.9 : 1.3) + a * (sw.secondary ? 1.8 : 2.8);
        ctx.beginPath();
        ctx.arc(sw.x, sw.y, sw.r, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (this.wakeTrail.length >= 2) {
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (let i = 1; i < this.wakeTrail.length; i++) {
        const p0 = this.wakeTrail[i - 1]!;
        const p1 = this.wakeTrail[i]!;
        const age = (now - p1.t) / 300;
        if (age >= 1) continue;
        const frac = i / this.wakeTrail.length;
        ctx.globalAlpha = (1 - age) * frac * 0.6;
        ctx.strokeStyle = theme.wakeColor;
        ctx.lineWidth = 1.2 + frac * 2.6;
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        ctx.stroke();
      }
      ctx.restore();
    }

    if (this.blackHole.active) {
      this.drawBlackHole(ctx, theme);
    }

    // 6. Velocity motion trails
    if (!this.prefersReducedMotion) {
      for (const b of this.bodies) {
        if (b.state !== "active" || b.trailCount < 2 || b.alpha <= 0.1) continue;
        const av = this.avatarCache.get(b.data.id);
        const trailColor =
          b.data.tier === "core"
            ? theme.rimCoreLight
            : b.data.tier === "active"
              ? theme.rimActiveLight
              : av?.color || theme.rimRegularLight;
        ctx.save();
        ctx.fillStyle = trailColor;
        for (let i = 0; i < b.trailCount; i++) {
          const idx = (b.trailHead - 1 - i + TRAIL_CAP * 2) % TRAIL_CAP;
          const frac = 1 - i / TRAIL_CAP;
          const ghostR = b.r * b.scale * (0.48 + frac * 0.34);
          if (ghostR < 2) continue;
          ctx.globalAlpha = b.alpha * (1 - b.dimAmount * 0.72) * frac * frac * 0.17;
          ctx.beginPath();
          ctx.arc(b.trailX[idx]!, b.trailY[idx]!, ghostR, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    // 7. Layered badges: regular -> highlighted/search/cohort -> cohort arcs -> focused top badge
    const focusTarget = this.pointer.hoverBody || this.selectedBody;
    const regularLayer: PhysicsBody[] = [];
    const highlightedLayer: PhysicsBody[] = [];
    const topLayer: PhysicsBody[] = [];

    for (const b of this.bodies) {
      if (b.alpha <= 0.01 || b.spawnDelay > 0) continue;
      if (b === this.pointer.dragBody || b === focusTarget) {
        topLayer.push(b);
      } else if (b.searchGlow > 0.25 || b.cohortGlow > 0.25) {
        highlightedLayer.push(b);
      } else {
        regularLayer.push(b);
      }
    }

    for (const b of regularLayer) this.drawBadge(ctx, b, theme, false);
    for (const b of highlightedLayer) this.drawBadge(ctx, b, theme, false);

    if (focusTarget && !this.pointer.dragBody && !this.blackHole.active) {
      this.drawCohortLinks(ctx, focusTarget, theme);
    }
    this.drawAmbientSpark(ctx, theme);
    for (const b of topLayer) this.drawBadge(ctx, b, theme, true);

    // 8. Contact flashes + sparks
    this.drawContactFlashes(ctx, theme);
    if (this.sparks.length > 0) {
      ctx.save();
      for (const s of this.sparks) {
        const a = Math.max(0, s.life / s.maxLife);
        ctx.globalAlpha = a * 0.88;
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r * (0.45 + 0.55 * a), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  private drawBlackHole(ctx: CanvasRenderingContext2D, theme: PoolThemePalette): void {
    const bh = this.blackHole;
    const pulse = 1 + Math.sin(this.simTime * 10) * 0.08;
    const baseR = (28 + bh.charge * 46) * pulse;
    ctx.save();
    const glow = ctx.createRadialGradient(bh.x, bh.y, 4, bh.x, bh.y, baseR * 2.4);
    glow.addColorStop(0, theme.vortexCore);
    glow.addColorStop(0.45, theme.vortexGlow);
    glow.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(bh.x, bh.y, baseR * 2.4, 0, Math.PI * 2);
    ctx.fill();

    if (!this.prefersReducedMotion) {
      ctx.save();
      ctx.translate(bh.x, bh.y);
      ctx.rotate(this.simTime * (2.6 + bh.charge * 1.4));
      ctx.lineCap = "round";
      ctx.strokeStyle = theme.vortexRing;
      for (let arm = 0; arm < 3; arm++) {
        const startAng = (arm * Math.PI * 2) / 3;
        ctx.globalAlpha = 0.24 + bh.charge * 0.34;
        ctx.lineWidth = 1.2 + bh.charge * 0.7;
        ctx.beginPath();
        for (let k = 0; k <= 14; k++) {
          const frac = k / 14;
          const rSpiral = baseR * (0.3 + frac * 1.5);
          const ang = startAng + frac * 1.6;
          const px = Math.cos(ang) * rSpiral;
          const py = Math.sin(ang) * rSpiral;
          if (k === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.strokeStyle = theme.vortexRing;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 6]);
    ctx.lineDashOffset = -this.simTime * 36;
    ctx.beginPath();
    ctx.arc(bh.x, bh.y, baseR * 1.05, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }

  private drawCohortLinks(
    ctx: CanvasRenderingContext2D,
    target: PhysicsBody,
    theme: PoolThemePalette,
  ): void {
    if (this.activeCohortPeers.length === 0) return;
    ctx.save();
    ctx.lineCap = "round";
    for (let i = 0; i < this.activeCohortPeers.length; i++) {
      const peer = this.activeCohortPeers[i]!;
      if (peer.state !== "active") continue;
      const dx = peer.x - target.x;
      const dy = peer.y - target.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 4) continue;
      const mx = (target.x + peer.x) * 0.5;
      const my = (target.y + peer.y) * 0.5;
      const nx = -dy / dist;
      const ny = dx / dist;
      const side = (target.id + peer.id) & 1 ? 1 : -1;
      const bow = Math.min(34, dist * 0.14) * side;
      const cx = mx + nx * bow;
      const cy = my + ny * bow;
      const alpha = Math.min(target.alpha, peer.alpha) * (0.45 + target.hoverBoost * 0.55);

      ctx.globalAlpha = alpha * 0.3;
      ctx.strokeStyle = theme.cohortGlow;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(target.x, target.y);
      ctx.quadraticCurveTo(cx, cy, peer.x, peer.y);
      ctx.stroke();

      ctx.globalAlpha = alpha * 0.82;
      ctx.strokeStyle = theme.cohortLine;
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      ctx.moveTo(target.x, target.y);
      ctx.quadraticCurveTo(cx, cy, peer.x, peer.y);
      ctx.stroke();

      const t = (this.simTime * 0.58 + i * 0.19) % 1;
      const inv = 1 - t;
      const px = inv * inv * target.x + 2 * inv * t * cx + t * t * peer.x;
      const py = inv * inv * target.y + 2 * inv * t * cy + t * t * peer.y;
      ctx.globalAlpha = alpha * 0.92;
      ctx.fillStyle = theme.cohortDot;
      ctx.beginPath();
      ctx.arc(px, py, 2.0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  private drawAmbientSpark(ctx: CanvasRenderingContext2D, theme: PoolThemePalette): void {
    if (!this.ambientSpark.active || this.prefersReducedMotion || this.ambientSpark.bodyId === null)
      return;
    const target = this.bodyById.get(this.ambientSpark.bodyId);
    if (!target || target.state !== "active") return;
    const p = Math.min(1, this.ambientSpark.age / this.ambientSpark.duration);
    const rippleEnv = Math.sin(p * Math.PI);
    if (rippleEnv <= 0.01) return;

    ctx.save();
    const rippleR = target.r * (1.06 + p * 0.55);
    ctx.globalAlpha = rippleEnv * 0.42 * target.alpha;
    ctx.strokeStyle = getTierFocusRingColor(target.data.tier, theme);
    ctx.lineWidth = 1.3 * (1 - p * 0.45);
    ctx.beginPath();
    ctx.arc(target.x, target.y - 1.6 * Math.pow(rippleEnv, 1.35), rippleR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    if (
      this.ambientSpark.age < this.ambientSpark.linkDuration &&
      this.ambientSpark.peerIds.length > 0
    ) {
      const lp = Math.min(1, this.ambientSpark.age / this.ambientSpark.linkDuration);
      const lEnv = Math.sin(lp * Math.PI);
      const travelT = 1 - Math.pow(1 - lp, 2.15);
      ctx.save();
      ctx.lineCap = "round";
      for (const peerId of this.ambientSpark.peerIds) {
        const peer = this.bodyById.get(peerId);
        if (!peer || peer.state !== "active") continue;
        const dx = peer.x - target.x;
        const dy = peer.y - target.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 6) continue;
        const mx = (target.x + peer.x) * 0.5;
        const my = (target.y + peer.y) * 0.5;
        const nx = -dy / dist;
        const ny = dx / dist;
        const side = (target.id + peer.id) & 1 ? 1 : -1;
        const bow = Math.min(24, dist * 0.14) * side;
        const cx = mx + nx * bow;
        const cy = my + ny * bow;
        const alpha = lEnv * target.alpha * peer.alpha;
        if (alpha <= 0.015) continue;

        ctx.globalAlpha = alpha * 0.4;
        ctx.strokeStyle = theme.ambientLink;
        ctx.lineWidth = 0.95;
        ctx.beginPath();
        ctx.moveTo(target.x, target.y);
        ctx.quadraticCurveTo(cx, cy, peer.x, peer.y);
        ctx.stroke();

        const invT = 1 - travelT;
        const px = invT * invT * target.x + 2 * invT * travelT * cx + travelT * travelT * peer.x;
        const py = invT * invT * target.y + 2 * invT * travelT * cy + travelT * travelT * peer.y;
        ctx.globalAlpha = alpha * 0.9;
        ctx.fillStyle = theme.ambientDot;
        ctx.beginPath();
        ctx.arc(px, py, 1.7, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  private drawContactFlashes(ctx: CanvasRenderingContext2D, theme: PoolThemePalette): void {
    if (this.prefersReducedMotion) return;
    ctx.save();
    ctx.lineCap = "round";
    for (const cf of this.contactFlashes) {
      if (!cf.active) continue;
      const p = cf.age / cf.duration;
      const fade = (1 - p) * (1 - p);
      if (fade <= 0.02) continue;
      const tx = -cf.ny;
      const ty = cf.nx;
      const halfSpan = (5.5 + cf.strength * 6.5) * (0.7 + p * 0.55);
      ctx.globalAlpha = fade * (0.42 + cf.strength * 0.45);
      ctx.strokeStyle = theme.contactFlash;
      ctx.lineWidth = 1.5 * (1 - p * 0.4);
      ctx.beginPath();
      ctx.moveTo(cf.x - tx * halfSpan, cf.y - ty * halfSpan);
      ctx.lineTo(cf.x + tx * halfSpan, cf.y + ty * halfSpan);
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawBadge(
    ctx: CanvasRenderingContext2D,
    b: PhysicsBody,
    theme: PoolThemePalette,
    isHighlighted: boolean,
  ): void {
    let ambientEnv = 0;
    if (
      this.ambientSpark.active &&
      !this.prefersReducedMotion &&
      this.ambientSpark.bodyId === b.id
    ) {
      const ap = Math.min(1, this.ambientSpark.age / this.ambientSpark.duration);
      ambientEnv = Math.pow(Math.sin(ap * Math.PI), 1.35);
    }

    const boostScale =
      1 + b.hoverBoost * 0.072 + b.cohortGlow * 0.025 + b.searchGlow * 0.05 + ambientEnv * 0.055;
    const r = b.r * b.scale * boostScale;
    if (r < 2 || b.alpha <= 0.01) return;

    const c = b.data;
    const av = this.avatarCache.get(c.id);
    const isHero = c.id === 1;
    const isCore = c.tier === "core";
    const isActive = c.tier === "active";
    const effectiveAlpha = b.alpha * (1 - b.dimAmount * 0.76);

    let lx = -0.32;
    let ly = -0.947;
    let cursorWeight = 0;
    if (this.cursorLight.strength > 0.01) {
      const ldx = this.cursorLight.x - b.x;
      const ldy = this.cursorLight.y - b.y;
      const lDistSq = ldx * ldx + ldy * ldy;
      if (lDistSq < 67600) {
        const lDist = Math.sqrt(lDistSq) || 1;
        const u = 1 - lDist / 260;
        cursorWeight = u * u * (3 - 2 * u) * this.cursorLight.strength;
        const centerSoft = Math.min(1, lDist / (r * 0.85 + 12));
        const blend = cursorWeight * 0.82;
        const bxL = lx * (1 - blend) + (ldx / lDist) * centerSoft * blend;
        const byL = ly * (1 - blend) + (ldy / lDist) * centerSoft * blend;
        const lenL = Math.hypot(bxL, byL) || 1;
        lx = bxL / lenL;
        ly = byL / lenL;
      }
    }

    let sweepBoost = 0;
    if (this.sweepState.active && !this.prefersReducedMotion && this.sweepState.env > 0.01) {
      const dSweep = Math.abs(b.x + b.y * 0.65 - this.sweepState.pos);
      if (dSweep < this.sweepState.halfWidth) {
        const su = 1 - dSweep / this.sweepState.halfWidth;
        sweepBoost = su * su * (3 - 2 * su) * this.sweepState.env;
      }
    }

    const coreBreath = isCore
      ? this.prefersReducedMotion
        ? 0.5
        : 0.5 + 0.5 * Math.sin(this.simTime * ((Math.PI * 2) / 4.2) + b.seed * 0.13)
      : 0;

    ctx.save();
    ctx.globalAlpha = effectiveAlpha;
    ctx.translate(b.x, b.y - ambientEnv * 1.6);

    if (Math.abs(b.deform) > 0.0008) {
      const sx = Math.max(0.88, Math.min(1.075, 1 + b.deform));
      ctx.rotate(b.deformAngle);
      ctx.scale(sx, 1 / sx);
      ctx.rotate(-b.deformAngle);
    }

    // 1. Contact shadow (zero shadowBlur on resting badges for locked 60/120fps)
    const needsGlowShadow = isHighlighted || b.searchGlow > 0.3 || b.cohortGlow > 0.3;
    const shadowOffsetY = isHighlighted ? 6 : this.zeroG ? 4 : 2.2 + ambientEnv * 1.8;
    if (needsGlowShadow) {
      ctx.save();
      ctx.beginPath();
      ctx.shadowColor = isHighlighted
        ? theme.hoverGlow
        : b.searchGlow > 0.3
          ? theme.searchGlow
          : theme.cohortGlow;
      ctx.shadowBlur = isHighlighted ? 16 : 12;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = shadowOffsetY;
      ctx.arc(0, 0, r - 0.5, 0, Math.PI * 2);
      ctx.fillStyle = theme.badgeBase;
      ctx.fill();
      ctx.restore();
    } else {
      ctx.beginPath();
      ctx.arc(0, shadowOffsetY, r + (isCore ? 1.2 + coreBreath * 0.8 : 0.4), 0, Math.PI * 2);
      ctx.fillStyle = theme.badgeShadow;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(0, 0, r - 0.5, 0, Math.PI * 2);
      ctx.fillStyle = theme.badgeBase;
      ctx.fill();
    }

    // 2. Outer halo
    if (isHighlighted) {
      ctx.beginPath();
      ctx.arc(0, 0, r + 3.2, 0, Math.PI * 2);
      ctx.strokeStyle = theme.rimHover;
      ctx.lineWidth = 1.7;
      ctx.globalAlpha = effectiveAlpha * 0.52;
      ctx.stroke();
      ctx.globalAlpha = effectiveAlpha;
    } else if (b.searchGlow > 0.15) {
      const pulse = 1 + Math.sin(this.simTime * 5.2 + b.seed) * 0.3;
      ctx.beginPath();
      ctx.arc(0, 0, r + 2.8 + pulse, 0, Math.PI * 2);
      ctx.strokeStyle = theme.searchRim;
      ctx.lineWidth = 1.85;
      ctx.globalAlpha = effectiveAlpha * 0.68 * b.searchGlow;
      ctx.stroke();
      ctx.globalAlpha = effectiveAlpha;
    } else if (b.cohortGlow > 0.15) {
      ctx.beginPath();
      ctx.arc(0, 0, r + 2.6, 0, Math.PI * 2);
      ctx.strokeStyle = theme.cohortRim;
      ctx.lineWidth = 1.6;
      ctx.globalAlpha = effectiveAlpha * 0.55 * b.cohortGlow;
      ctx.stroke();
      ctx.globalAlpha = effectiveAlpha;
    } else if (isHero) {
      ctx.beginPath();
      ctx.arc(0, 0, r + 2.4 + coreBreath * 1.2, 0, Math.PI * 2);
      ctx.strokeStyle = theme.rimCoreHeroGlow;
      ctx.lineWidth = 2.0 + coreBreath * 0.7;
      ctx.globalAlpha = effectiveAlpha * (0.76 + coreBreath * 0.28);
      ctx.stroke();
      ctx.globalAlpha = effectiveAlpha;
    } else if (isCore) {
      ctx.beginPath();
      ctx.arc(0, 0, r + 1.8 + coreBreath * 1.0, 0, Math.PI * 2);
      ctx.strokeStyle = theme.rimCoreHalo;
      ctx.lineWidth = 1.6 + coreBreath * 0.55;
      ctx.globalAlpha = effectiveAlpha * (0.72 + coreBreath * 0.32);
      ctx.stroke();
      ctx.globalAlpha = effectiveAlpha;
    } else if (isActive) {
      ctx.beginPath();
      ctx.arc(0, 0, r + 1.4, 0, Math.PI * 2);
      ctx.strokeStyle = theme.rimActiveHalo;
      ctx.lineWidth = 1.3;
      ctx.stroke();
    }

    // 3 & 4. Single-pass clipped avatar + glass dome sheen
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, r - 0.6, 0, Math.PI * 2);
    ctx.clip();

    const hasRot = Math.abs(b.angle) > 0.0005;
    if (hasRot) ctx.rotate(b.angle);

    if (av && av.loaded && av.img) {
      ctx.drawImage(av.img, -r, -r, r * 2, r * 2);
    } else {
      ctx.fillStyle = av ? av.color : "#64748b";
      ctx.fillRect(-r, -r, r * 2, r * 2);
      const fontSize = Math.max(9, Math.round(r * 0.72));
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif`;
      ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(av ? av.initials : "?", 0, 0.5);
    }

    if (hasRot) ctx.rotate(-b.angle);

    const sheen = ctx.createLinearGradient(lx * r, ly * r, -lx * r, -ly * r);
    sheen.addColorStop(0, theme.specularTop);
    sheen.addColorStop(0.3, "rgba(255,255,255,0)");
    sheen.addColorStop(0.74, "rgba(0,0,0,0)");
    sheen.addColorStop(1, theme.specularBottom);
    ctx.fillStyle = sheen;
    ctx.fillRect(-r, -r, r * 2, r * 2);

    const crescentAngle = Math.atan2(ly, lx) + Math.PI * 0.5;
    ctx.beginPath();
    ctx.ellipse(lx * r * 0.48, ly * r * 0.48, r * 0.42, r * 0.17, crescentAngle, 0, Math.PI * 2);
    ctx.fillStyle = theme.specularCrescent;
    ctx.fill();

    const glintBoost = Math.min(1, cursorWeight * 0.48 + sweepBoost * 0.78);
    if (glintBoost > 0.04) {
      ctx.globalAlpha = effectiveAlpha * glintBoost * 0.72;
      ctx.beginPath();
      ctx.ellipse(
        lx * r * 0.46,
        ly * r * 0.46,
        r * (0.44 + sweepBoost * 0.1),
        r * 0.18,
        crescentAngle,
        0,
        Math.PI * 2,
      );
      ctx.fillStyle = theme.sweepCrescent;
      ctx.fill();
    }
    ctx.restore();

    // 5. Crisp metallic bezel rim
    const rimX = lx * r;
    const rimY = ly * r;
    ctx.beginPath();
    ctx.arc(0, 0, r - 0.65, 0, Math.PI * 2);
    if (isHighlighted) {
      ctx.strokeStyle = theme.rimHover;
      ctx.lineWidth = 2.1;
    } else if (b.searchGlow > 0.35) {
      ctx.strokeStyle = theme.searchRim;
      ctx.lineWidth = 2.1;
    } else if (b.cohortGlow > 0.35) {
      ctx.strokeStyle = theme.cohortRim;
      ctx.lineWidth = 1.85;
    } else if (isHero) {
      const g = ctx.createLinearGradient(rimX, rimY, -rimX, -rimY);
      g.addColorStop(0, theme.rimCoreHeroLight);
      g.addColorStop(1, theme.rimCoreHeroDark);
      ctx.strokeStyle = g;
      ctx.lineWidth = 2.2;
    } else if (isCore) {
      const g = ctx.createLinearGradient(rimX, rimY, -rimX, -rimY);
      g.addColorStop(0, theme.rimCoreLight);
      g.addColorStop(1, theme.rimCoreDark);
      ctx.strokeStyle = g;
      ctx.lineWidth = 1.8;
    } else if (isActive) {
      const g = ctx.createLinearGradient(rimX, rimY, -rimX, -rimY);
      g.addColorStop(0, theme.rimActiveLight);
      g.addColorStop(1, theme.rimActiveDark);
      ctx.strokeStyle = g;
      ctx.lineWidth = 1.45;
    } else if (c.tier === "regular") {
      const g = ctx.createLinearGradient(rimX, rimY, -rimX, -rimY);
      g.addColorStop(0, theme.rimRegularLight);
      g.addColorStop(1, theme.rimRegularDark);
      ctx.strokeStyle = g;
      ctx.lineWidth = 1.15;
    } else {
      ctx.strokeStyle = theme.rimCommunity;
      ctx.lineWidth = 1.0;
    }
    ctx.stroke();

    const rimSpark = Math.min(1, cursorWeight * 0.56 + sweepBoost * 0.85);
    if (rimSpark > 0.06 && !isHighlighted) {
      const lightAng = Math.atan2(ly, lx);
      ctx.save();
      ctx.globalAlpha = effectiveAlpha * rimSpark * (this.themeMode === "light" ? 0.6 : 0.46);
      ctx.strokeStyle = theme.sweepRim;
      ctx.lineWidth = isCore ? 1.7 : 1.25;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(0, 0, r - 0.7, lightAng - 0.72, lightAng + 0.72);
      ctx.stroke();
      ctx.restore();
    }

    ctx.restore();
  }
}

export function pickMilestones(
  tags: readonly ContributorReleaseTag[],
): readonly ContributorReleaseTag[] {
  if (tags.length === 0) return [];
  if (tags.length <= 4) return tags;
  const first = tags[0]!;
  const last = tags[tags.length - 1]!;
  const mid1 = tags[Math.round((tags.length - 1) * 0.33)]!;
  const mid2 = tags[Math.round((tags.length - 1) * 0.66)]!;
  return [first, mid1, mid2, last];
}
