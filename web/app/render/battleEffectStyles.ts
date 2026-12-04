export type ElementStyle = {
  fill: string;
  ring: string;
  core: string;
  trail: string;
};

type ElementTheme = "physical" | "slash" | "martial" | "heavy" | "fire" | "ice" | "poison" | "holy" | "lightning" | "rage";

export type ProjectileStyle = {
  kind: "orb" | "shard" | "lightning" | "arrow";
  core: string;
  glow: string;
  trail: string;
  radius: number;
  arcHeight: number;
};

export function resolveElementTheme(effect: string, skillName: string, classId: number): ElementTheme {
  const normalized = `${String(effect ?? "")} ${String(skillName ?? "")}`.toLowerCase();
  if (/rage|berserk|barbarian|heavy/.test(normalized) || classId === 10) {
    return "rage";
  }
  if (/lightning|thunder|chain|eldritch|warlock|雷|邪能/.test(normalized) || classId === 9) {
    return "lightning";
  }
  if (/fire|scorch|flame|火|灼/.test(normalized) || classId === 7) {
    return "fire";
  }
  if (/ice|frost|blizzard|cold|freez|冰|霜|冻结|暴风雪/.test(normalized) || classId === 8) {
    return "ice";
  }
  if (/poison|toxic|venom|mist|毒/.test(normalized) || classId === 5) {
    return "poison";
  }
  if (/holy|bless|heal|revive|revivify|lay on hands|paladin|cleric|治疗|复活|祝福|圣/.test(normalized) || classId === 4 || classId === 6) {
    return "holy";
  }
  if (/monk|martial|ki|渗透|调息/.test(normalized) || classId === 3) {
    return "martial";
  }
  if (/sneak|cunning|blade|rogue|assassinate/.test(normalized) || classId === 1) {
    return "slash";
  }
  if (/pressure|fighter|warhammer|mace|strike/.test(normalized) || classId === 2) {
    return "physical";
  }
  return "physical";
}

export function resolveElementStyle(theme: ElementTheme): ElementStyle {
  switch (theme) {
    case "fire":
      return { fill: "rgba(255, 105, 48, 0.24)", ring: "rgba(255, 184, 77, 0.9)", core: "#ff9f1c", trail: "rgba(255, 87, 34, 0.64)" };
    case "ice":
      return { fill: "rgba(76, 201, 240, 0.2)", ring: "rgba(202, 240, 248, 0.92)", core: "#caf0f8", trail: "rgba(144, 202, 249, 0.62)" };
    case "poison":
      return { fill: "rgba(46, 204, 113, 0.2)", ring: "rgba(128, 237, 153, 0.88)", core: "#b7efc5", trail: "rgba(46, 204, 113, 0.56)" };
    case "holy":
      return { fill: "rgba(255, 243, 176, 0.2)", ring: "rgba(255, 244, 179, 0.92)", core: "#fff3b0", trail: "rgba(255, 209, 102, 0.58)" };
    case "lightning":
      return { fill: "rgba(173, 216, 255, 0.18)", ring: "rgba(255, 242, 179, 0.92)", core: "#fff3b0", trail: "rgba(173, 216, 255, 0.78)" };
    case "rage":
    case "heavy":
      return { fill: "rgba(239, 71, 111, 0.23)", ring: "rgba(255, 120, 117, 0.92)", core: "#ff6b6b", trail: "rgba(255, 82, 82, 0.58)" };
    case "martial":
      return { fill: "rgba(128, 237, 153, 0.18)", ring: "rgba(202, 255, 191, 0.82)", core: "#caffbf", trail: "rgba(128, 237, 153, 0.48)" };
    case "slash":
      return { fill: "rgba(255, 209, 102, 0.18)", ring: "rgba(255, 244, 179, 0.86)", core: "#ffe66d", trail: "rgba(255, 209, 102, 0.52)" };
    case "physical":
    default:
      return { fill: "rgba(255, 209, 102, 0.2)", ring: "rgba(255, 244, 179, 0.84)", core: "#ffd166", trail: "rgba(255, 209, 102, 0.5)" };
  }
}

export function resolveProjectileStyle(effect: string, skillName: string, classId: number): ProjectileStyle {
  const normalized = `${String(effect ?? "")} ${String(skillName ?? "")}`.toLowerCase();

  if (/ranger|hunter|snare|shadow shot|ranger_basic_attack|ranger_hunter_shot|ranger_shadow_shot|ranger_snare_shot|游侠|狩猎|缠绕箭|暮影射击/.test(normalized)) {
    return {
      kind: "arrow",
      core: "#f6bd60",
      glow: "rgba(246, 189, 96, 0.9)",
      trail: "rgba(244, 162, 97, 0.7)",
      radius: 8,
      arcHeight: 16,
    };
  }

  if (/(lightning|thunder|eldritch|chain_lightning)/.test(normalized)) {
    return {
      kind: "lightning",
      core: "#fff3b0",
      glow: "rgba(255, 242, 179, 0.82)",
      trail: "rgba(173, 216, 255, 0.8)",
      radius: 7,
      arcHeight: 18,
    };
  }

  if (/(fire|flame|ash|burn)/.test(normalized)) {
    return {
      kind: "orb",
      core: "#ff9f1c",
      glow: "rgba(255, 69, 0, 0.78)",
      trail: "rgba(255, 140, 0, 0.58)",
      radius: 9,
      arcHeight: 26,
    };
  }

  if (/(ice|frost|blizzard|freez|cold)/.test(normalized)) {
    return {
      kind: "shard",
      core: "#caf0f8",
      glow: "rgba(76, 201, 240, 0.82)",
      trail: "rgba(173, 232, 244, 0.64)",
      radius: 8,
      arcHeight: 34,
    };
  }

  if (normalized.includes("poison")) {
    return {
      kind: "orb",
      core: "#b7efc5",
      glow: "rgba(46, 204, 113, 0.78)",
      trail: "rgba(46, 204, 113, 0.52)",
      radius: 8,
      arcHeight: 22,
    };
  }

  if (/(holy|radiant|cleric|paladin)/.test(normalized)) {
    return {
      kind: "orb",
      core: "#fff3b0",
      glow: "rgba(255, 243, 176, 0.82)",
      trail: "rgba(255, 209, 102, 0.56)",
      radius: 9,
      arcHeight: 26,
    };
  }

  if (normalized.includes("poison") || normalized.includes("venom")) {
    return {
      kind: "orb",
      core: "#b7efc5",
      glow: "rgba(82, 183, 136, 0.78)",
      trail: "rgba(128, 237, 153, 0.48)",
      radius: 8,
      arcHeight: 24,
    };
  }

  return {
    kind: "orb",
    core: "#ff9f1c",
    glow: "rgba(255, 127, 80, 0.82)",
    trail: "rgba(255, 209, 102, 0.52)",
    radius: 10,
    arcHeight: 28,
  };
}
