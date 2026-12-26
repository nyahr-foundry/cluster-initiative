export const MODULE_ID = "cluster-initiative";

export const MODULE_VERSION = "1.3.0";

export const FLAG_KEY = "clusters";

export const CLUSTER_PALETTE = [
  "#d4a656", // Brass Gold
  "#d9485f", // Crimson
  "#4b8df8", // Cobalt
  "#2fb380", // Emerald
  "#9b6df0", // Violet
  "#df7b42", // Copper
  "#14b8a6", // Teal
  "#e879a9"  // Rose
];

export const SETTING_KEYS = {
  SCENE_CLUSTERS: "sceneClusters",
  SHOW_CONTROL_BUTTON: "showControlButton",
  SHOW_CANVAS_MARKERS: "showCanvasMarkers",
  BADGE_SCALE: "badgeScale",
  SHOW_CANVAS_LINKS: "showCanvasLinks",
  LINK_TRIGGER_ON_HOVER: "linkTriggerOnHover",
  SYNC_FRIGHTENED: "syncFrightened",
  SYNC_START_TURN: "syncStartTurn",
  SYNC_STUNNED: "syncStunned",
  POST_SUCCESSION_CHAT: "postSuccessionChat",
  POST_END_TURN_DIGEST: "postEndTurnDigest",
  ENLIST_LEADER_ON_SUB_COMBAT: "enlistLeaderOnSubordinateCombat",
  OVERFLOW_DAMAGE: "enableOverflowDamage",
  POST_OVERFLOW_CHAT: "postOverflowChat",
  CLUSTER_PRESETS: "clusterPresets",
  FACTION_PRESETS: "factionPresets",
  SCENE_FACTIONS: "sceneFactions",
  INITIATIVE_MODE: "initiativeMode"
};

export const FORMATION_TYPES = Object.freeze({
  COMPACT: "compact",
  LINE: "line",
  WEDGE: "wedge"
});

export const WAYPOINT_STRIDE_MODES = Object.freeze({
  ONE: "1",
  TWO: "2",
  THREE: "3",
  FULL: "full"
});

export const INITIATIVE_MODES = Object.freeze({
  CLUSTER: "cluster",
  FACTION: "faction"
});

export const DRAG_MIME = "text/plain";
export const DRAG_TYPE_CLUSTER_TOKEN = "ClusterInitiativeToken";

export const DAMAGE_PIPELINE_PHASES = Object.freeze({
  SHIELDS: "shields",
  ARMOR: "armor",
  PLATES: "plates",
  HP: "hp",
  CORE: "core",
  POST_PLATES: "post-plates",
  OVERFLOW: "overflow",
  POST: "post"
});
