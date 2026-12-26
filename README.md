# NYAHR Cluster Initiative

> Streamlines large Pathfinder 2e encounters by grouping subordinates under squad leaders or full faction (IGOUGO) turns, featuring unified HP pools, lethal overflow damage chaining, automatic leader succession, zero-double-tick effect sync, private formation presets, and waypoint navigation.

- **Module ID**: `cluster-initiative`
- **Version**: `1.3.0`
- **Foundry VTT Compatibility**: v14 – v14 (verified on `14.371`)
- **Game Systems**: Pathfinder 2e (8.0+, verified 8.7.2) on Foundry VTT v14
- **License**: MIT (`Copyright (c) 2026 NYAHR Foundry Team`)

## Features

- **Leader-Proxied Squad Clusters & Faction (IGOUGO) Mode**: Roll initiative once per squad or faction while preserving accurate full-encounter threat and XP calculations.
- **Lethal Overflow Damage Chaining**: Excess lethal damage dealt to a cluster member automatically cascades to living subordinates (running safely at the end of the damage pipeline with reentrancy guards).
- **Automatic Leader Succession**: When a squad leader falls, command automatically transfers to a surviving subordinate and maintains combat tracker continuity.
- **Zero-Double-Tick Synchronized Turn Effects**: Synchronizes persistent damage, frightened decay, and duration effects for subordinates on the leader's turn without double-ticking.
- **GM-Private Formation Presets & Waypoint Advancement**: Save reusable squad/faction formations privately (`user` scope), spawn zero-overlap grid or hex deployments in one transaction, and advance squads toward canvas waypoints.
- **GM-Only Canvas Overlay**: Displays leader-to-member links, color badges, and waypoint markers exclusively for GMs.

## Installation

### Foundry VTT Manifest URL (Recommended)

1. Open Foundry VTT and go to **Add-on Modules -> Install Module**.
2. Paste the following Manifest URL into the **Manifest URL** field and click **Install**:

```text
https://github.com/nyahr-foundry/cluster-initiative/releases/latest/download/module.json
```

3. Launch your World, open **Manage Modules**, and enable **NYAHR Cluster Initiative**.

## Compatibility

- **Foundry VTT**: Minimum `v14`, Verified `v14.371`, Maximum `v14`
- **Systems**: Pathfinder 2e (8.0+, verified 8.7.2) on Foundry VTT v14
- **Optional Modules**: `lib-wrapper`
- **Languages**: English (`en`), Simplified Chinese (`zh-Hans`, `zh-CN`, `cn`)

## Usage & API

- Open the Cluster Manager via the left token controls button or keybinding **`Alt+Shift+C`**.
- Drag tokens or select multiple tokens to form a cluster, designate a leader, and add the cluster to combat.
- Optional `lib-wrapper` is recommended for safe method chaining on `applyDamage` and encounter analysis.
- Programmatic API: `game.modules.get("cluster-initiative").api` (aliased at `globalThis.nyahrClusterInitiative`) exposes cluster, faction, preset, waypoint, and `mcp.healthCheck()` methods.

## NYAHR Foundry Ecosystem

Part of the open-source [**NYAHR Foundry**](https://github.com/nyahr-foundry) module collection. Install [**NYAHR Module Hub**](https://github.com/nyahr-foundry/nyahr-hub) for unified discovery, aggregated cross-module settings search, one-click quality presets, health diagnostics, and online update checks.

## Support & Issues

Report bugs or feature requests on [GitHub Issues](https://github.com/nyahr-foundry/cluster-initiative/issues).

## License

Released under the [MIT License](https://github.com/nyahr-foundry/cluster-initiative/blob/main/LICENSE).
