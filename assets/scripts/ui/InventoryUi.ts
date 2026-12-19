import {
  defineScript,
  prop,
  type ScriptUiNode,
  type ScriptUiPointerEvent,
  type ScriptUiStyle,
} from 'dojo/script';
import {
  BACKPACK_CAPACITY,
  getRarityMeta,
  ITEM_TYPE_LABELS,
  QUICK_USE_CAPACITY,
  SIGNAL_INVENTORY_ACTION,
  SIGNAL_INVENTORY_STATE_CHANGED,
  slotAcceptsItemType,
  type InventoryItemStack,
  type InventorySlotRef,
  type InventoryUiSnapshot,
  type InventoryZone,
  type ItemConfigRow,
} from '../inventory/ItemTypes';
import type { InventoryUiAction } from '../inventory/PlayerInventory';

const LAYER_HUD_QUICKBAR = 'equip_hud_quickbar';
const LAYER_FULLSCREEN_INV = 'equip_fullscreen_inventory';

interface DragState {
  readonly from: InventorySlotRef;
  readonly stack: InventoryItemStack;
  readonly startX: number;
  readonly startY: number;
  x: number;
  y: number;
  viewportW: number;
  viewportH: number;
  active: boolean;
}

interface InventoryUiRuntimeState {
  [key: string]: unknown;
  snapshot: InventoryUiSnapshot | null;
  hoveredNodeId: string | null;
  pointerX: number;
  pointerY: number;
  viewportW: number;
  viewportH: number;
  drag: DragState | null;
  uiDirty: boolean;
  lastTouchLayout: boolean;
  lastDragMoveRenderTime: number;
  unsubUi: (() => void) | null;
}

function parseSlotNodeId(nodeId: string): InventorySlotRef | null {
  if (!nodeId.startsWith('slot:')) return null;
  const parts = nodeId.split(':');
  if (parts.length !== 3) return null;
  const zone = parts[1] as InventoryZone;
  const index = Number(parts[2]);
  if (!Number.isInteger(index) || index < 0) return null;
  if (
    zone !== 'mainWeapon' &&
    zone !== 'invention' &&
    zone !== 'exoskeleton' &&
    zone !== 'quickUse' &&
    zone !== 'backpack'
  ) {
    return null;
  }
  return { zone, index };
}

function slotId(zone: InventoryZone, index: number): string {
  return `slot:${zone}:${index}`;
}

function getStackAt(snap: InventoryUiSnapshot, ref: InventorySlotRef): InventoryItemStack | null {
  switch (ref.zone) {
    case 'mainWeapon':
      return snap.mainWeapon;
    case 'invention':
      return snap.invention;
    case 'exoskeleton':
      return snap.exoskeleton;
    case 'quickUse':
      return snap.quickUse[ref.index] ?? null;
    case 'backpack':
      return snap.backpack[ref.index] ?? null;
  }
}

function buildItemVisualChildren(
  prefix: string,
  stack: InventoryItemStack,
  cfg: Readonly<ItemConfigRow> | undefined,
  iconSize: number,
  showStackBadge: boolean,
): ScriptUiNode[] {
  const rarity = getRarityMeta(stack.rarity);
  const children: ScriptUiNode[] = [];
  if (cfg?.iconAsset) {
    children.push({
      id: `${prefix}:icon`,
      kind: 'image',
      image: cfg.iconAsset,
      style: {
        width: iconSize,
        height: iconSize,
      },
    });
  } else {
    children.push({
      id: `${prefix}:fallback`,
      kind: 'text',
      text: (cfg?.displayName ?? stack.itemId).slice(0, 2),
      style: {
        fontSize: 13,
        fontWeight: 'bold',
        textColor: rarity.color,
        textAlign: 'center',
      },
    });
  }

  // Rarity tier corner pill (top-left)
  children.push({
    id: `${prefix}:tier`,
    kind: 'box',
    style: {
      position: 'absolute',
      left: 4,
      top: 4,
      padding: [1, 4, 1, 4],
      bgColor: '#090d14d4',
      borderRadius: 3,
    },
    children: [
      {
        id: `${prefix}:tier_txt`,
        kind: 'text',
        text: `T${rarity.tier}`,
        style: {
          fontSize: 9,
          fontWeight: 'bold',
          textColor: rarity.color,
        },
      },
    ],
  });

  if (showStackBadge && stack.quantity > 1) {
    children.push({
      id: `${prefix}:qty`,
      kind: 'box',
      style: {
        position: 'absolute',
        right: 4,
        bottom: 3,
        padding: [1, 5, 1, 5],
        bgColor: '#080c12e0',
        borderRadius: 3,
      },
      children: [
        {
          id: `${prefix}:qty_txt`,
          kind: 'text',
          text: `x${stack.quantity}`,
          style: {
            fontSize: 10.5,
            fontWeight: 'bold',
            textColor: '#F3F7FF',
          },
        },
      ],
    });
  }
  return children;
}

export default defineScript({
  displayName: 'Inventory & Quickbar Native UI',
  description:
    'TS-driven Bevy native UI (world.ui) rendering the 1-4 HUD quick-use bar, ground pickup prompt, and Tab fullscreen 6x6 drag-and-drop inventory.',

  props: {
    itemTable: prop.asset('data_table', {
      default: 'data/Items.dtable.json',
      label: 'Item DataTable',
    }),
  },

  state: (): InventoryUiRuntimeState => ({
    snapshot: null,
    hoveredNodeId: null,
    pointerX: 0,
    pointerY: 0,
    viewportW: 1280,
    viewportH: 720,
    drag: null,
    uiDirty: true,
    lastTouchLayout: false,
    lastDragMoveRenderTime: 0,
    unsubUi: null,
  }),

  onStart({ entity, props, state, world }) {
    const getCfg = (itemId: string) => world.data.getTableRow<ItemConfigRow>(props.itemTable, itemId);
    const dispatch = (action: InventoryUiAction) => {
      entity.emit(SIGNAL_INVENTORY_ACTION, action);
    };

    entity.on<InventoryUiSnapshot>(SIGNAL_INVENTORY_STATE_CHANGED, (snap) => {
      if (!snap) return;
      state.snapshot = snap;
      if (!snap.isOpen) {
        state.drag = null;
        state.hoveredNodeId = null;
      }
      state.uiDirty = true;
    });

    if (world.ui) {
      state.unsubUi = world.ui.onEvent((ev: ScriptUiPointerEvent) => {
        state.pointerX = ev.x;
        state.pointerY = ev.y;
        state.viewportW = Math.max(320, ev.viewportW || 1280);
        state.viewportH = Math.max(240, ev.viewportH || 720);

        const snap = state.snapshot;
        if (!snap) return;

        if (ev.kind === 'hoverEnter') {
          state.hoveredNodeId = ev.nodeId;
          state.uiDirty = true;
          return;
        }
        if (ev.kind === 'hoverLeave') {
          if (state.hoveredNodeId === ev.nodeId) {
            state.hoveredNodeId = null;
            state.uiDirty = true;
          }
          return;
        }

        if (ev.kind === 'pointerMove') {
          if (state.drag) {
            state.drag.x = ev.x;
            state.drag.y = ev.y;
            state.drag.viewportW = state.viewportW;
            state.drag.viewportH = state.viewportH;
            if (
              !state.drag.active &&
              Math.hypot(ev.x - state.drag.startX, ev.y - state.drag.startY) >= 5
            ) {
              state.drag.active = true;
            }
            if (state.drag.active && world.elapsedTime - state.lastDragMoveRenderTime >= 0.014) {
              state.lastDragMoveRenderTime = world.elapsedTime;
              state.uiDirty = true;
            }
          }
          return;
        }

        if (ev.kind === 'pointerDown') {
          if (ev.button === 0 && snap.isOpen) {
            const slotRef = parseSlotNodeId(ev.nodeId);
            if (slotRef) {
              const stack = getStackAt(snap, slotRef);
              if (stack) {
                state.drag = {
                  from: slotRef,
                  stack: { ...stack },
                  startX: ev.x,
                  startY: ev.y,
                  x: ev.x,
                  y: ev.y,
                  viewportW: state.viewportW,
                  viewportH: state.viewportH,
                  active: false,
                };
              }
            }
          }
          return;
        }

        if (ev.kind === 'pointerUp') {
          const drag = state.drag;
          state.drag = null;
          if (drag && drag.active) {
            const targetSlot = parseSlotNodeId(ev.nodeId);
            if (targetSlot) {
              dispatch({ type: 'moveOrSwap', from: drag.from, to: targetSlot });
            } else if (ev.nodeId === 'inv_backdrop' || ev.nodeId === '') {
              // Dropped outside inventory panels -> drop item back onto the 3D ground!
              dispatch({ type: 'dropSlot', slot: drag.from });
            }
            state.uiDirty = true;
          }
          return;
        }

        if (ev.kind === 'click') {
          if (ev.nodeId === 'btn_open_bag') {
            dispatch({ type: 'toggleOpen', open: true });
          } else if (ev.nodeId === 'btn_close_bag') {
            dispatch({ type: 'toggleOpen', open: false });
          } else if (ev.nodeId === 'btn_pickup_prompt') {
            dispatch({ type: 'pickupNearby' });
          } else if (ev.nodeId.startsWith('hud_quick:')) {
            const idx = Number(ev.nodeId.split(':')[1]);
            if (Number.isInteger(idx)) dispatch({ type: 'useQuickSlot', index: idx });
          }
          return;
        }

        if (ev.kind === 'rightClick' && snap.isOpen) {
          const slotRef = parseSlotNodeId(ev.nodeId);
          if (slotRef) {
            if (ev.shiftKey) {
              dispatch({ type: 'dropSlot', slot: slotRef });
            } else {
              dispatch({ type: 'quickEquipOrUnequip', slot: slotRef });
            }
          }
        }
      });
    }

    // Store helper on state for onFixedUpdate
    (state as Record<string, unknown>).__getCfg = getCfg;
  },

  onFixedUpdate({ state, world }) {
    if (!world.ui || !state.snapshot) return;
    const isTouchLayout = Boolean(world.ui.isTouchLayout?.());
    if (isTouchLayout !== state.lastTouchLayout) {
      state.lastTouchLayout = isTouchLayout;
      state.uiDirty = true;
    }
    if (!state.uiDirty) return;
    state.uiDirty = false;
    const snap = state.snapshot;
    const getCfg = (state as Record<string, unknown>).__getCfg as (
      itemId: string,
    ) => Readonly<ItemConfigRow> | undefined;

    // -----------------------------------------------------------------------
    // Layer 1: Always-on Combat HUD Quick-Use Bar (1-4) + Loot Pickup Prompt
    // -----------------------------------------------------------------------
    const hudChildren: ScriptUiNode[] = [];

    // Ground loot pickup prompt (bottom-center above skill bar)
    if (!snap.isOpen && snap.nearbyLoot) {
      const nl = snap.nearbyLoot;
      const rarity = getRarityMeta(nl.rarity);
      hudChildren.push({
        id: 'btn_pickup_prompt',
        kind: 'box',
        pointerEvents: true,
        style: {
          position: 'absolute',
          leftPct: 50,
          bottom: 118,
          margin: [0, 0, 0, -148],
          width: 296,
          padding: [8, 12, 8, 12],
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          bgColor: '#0c121ce8',
          bgColorBottom: '#080c13f0',
          borderColor: rarity.color,
          borderWidth: 1.5,
          chamferPx: 8,
          glowColor: rarity.color,
          glowIntensity: 0.55,
        },
        children: [
          {
            id: 'pickup_left',
            kind: 'box',
            style: { flexDirection: 'column', gap: 2 },
            children: [
              {
                id: 'pickup_meta_row',
                kind: 'box',
                style: { flexDirection: 'row', alignItems: 'center', gap: 6 },
                children: [
                  {
                    id: 'pickup_tier',
                    kind: 'text',
                    text: rarity.shortTag,
                    style: { fontSize: 10, fontWeight: 'bold', textColor: rarity.color },
                  },
                  {
                    id: 'pickup_type',
                    kind: 'text',
                    text: ITEM_TYPE_LABELS[nl.itemType],
                    style: { fontSize: 10, textColor: '#98a6bc' },
                  },
                ],
              },
              {
                id: 'pickup_name',
                kind: 'text',
                text: nl.quantity > 1 ? `${nl.displayName} ×${nl.quantity}` : nl.displayName,
                style: { fontSize: 13, fontWeight: 'bold', textColor: '#f2f6fc' },
              },
            ],
          },
          {
            id: 'pickup_keycap',
            kind: 'box',
            style: {
              padding: [4, 9, 4, 9],
              bgColor: '#192638',
              borderColor: rarity.color,
              borderWidth: 1,
              borderRadius: 4,
            },
            children: [
              {
                id: 'pickup_key_txt',
                kind: 'text',
                text: 'G 拾取',
                style: { fontSize: 11.5, fontWeight: 'bold', textColor: '#eef6ff' },
              },
            ],
          },
        ],
      });
    }

    // Transient feedback toast
    if (snap.toastText) {
      hudChildren.push({
        id: 'hud_toast',
        kind: 'box',
        style: {
          position: 'absolute',
          right: 24,
          bottom: 124,
          padding: [6, 12, 6, 12],
          bgColor: '#0b1018e6',
          borderColor: snap.toastColor || '#3BA7FF',
          borderWidth: 1.2,
          chamferPx: 6,
        },
        children: [
          {
            id: 'hud_toast_txt',
            kind: 'text',
            text: snap.toastText,
            style: { fontSize: 11.5, fontWeight: 'bold', textColor: '#eaf2ff' },
          },
        ],
      });
    }

    // Bottom-right Quick-Use Bar (Slots 1-4 ONLY on HUD, per specification)
    const quickHudSlots: ScriptUiNode[] = [];
    for (let i = 0; i < QUICK_USE_CAPACITY; i++) {
      const stack = snap.quickUse[i];
      const cfg = stack ? getCfg(stack.itemId) : undefined;
      const rarity = stack ? getRarityMeta(stack.rarity) : null;
      const cdRem = snap.quickCooldowns[i] ?? 0;
      const cdTot = snap.quickCooldownTotals[i] ?? 0;
      const cdFrac = cdRem > 0 && cdTot > 0 ? Math.min(1, cdRem / cdTot) : 0;

      const slotChildren: ScriptUiNode[] = stack
        ? buildItemVisualChildren(`hq_${i}`, stack, cfg, 40, true)
        : [
            {
              id: `hq_${i}_empty`,
              kind: 'text',
              text: '+',
              style: { fontSize: 14, textColor: '#3a4a62' },
            },
          ];

      quickHudSlots.push({
        id: `hud_quick_wrap:${i}`,
        kind: 'box',
        style: { flexDirection: 'column', alignItems: 'center', gap: 4 },
        children: [
          {
            id: `hud_quick:${i}`,
            kind: 'box',
            pointerEvents: true,
            style: {
              width: 54,
              height: 54,
              justifyContent: 'center',
              alignItems: 'center',
              bgColor: rarity ? rarity.slotBg : '#0d131dd9',
              bgColorBottom: '#080c13e6',
              borderColor: rarity ? rarity.color : '#2c3b52cc',
              borderWidth: rarity ? 1.8 : 1.1,
              chamferPx: 7,
              glowColor: rarity ? rarity.color : '#2c3b52',
              glowIntensity: rarity ? 0.58 : 0.0,
              cooldownFraction: cdFrac,
            },
            children: slotChildren,
          },
          {
            id: `hq_key_${i}`,
            kind: 'box',
            style: {
              minWidth: 18,
              height: 16,
              padding: [0, 5, 0, 5],
              justifyContent: 'center',
              alignItems: 'center',
              bgColor: '#121926e6',
              borderColor: rarity ? rarity.color : '#3c4e6b',
              borderWidth: 1,
              borderRadius: 3,
            },
            children: [
              {
                id: `hq_key_t_${i}`,
                kind: 'text',
                text: String(i + 1),
                style: { fontSize: 10, fontWeight: 'bold', textColor: '#e4ecf7' },
              },
            ],
          },
        ],
      });
    }

    // Quick-Use Bar (Desktop: bottom-right; Mobile/Touch: top-right to clear bottom-right combat cluster)
    hudChildren.push({
      id: 'hud_quickbar_anchor',
      kind: 'box',
      style: isTouchLayout
        ? {
            position: 'absolute',
            right: 16,
            top: 14,
            flexDirection: 'column',
            alignItems: 'end',
            gap: 4,
          }
        : {
            position: 'absolute',
            right: 24,
            bottom: 18,
            flexDirection: 'column',
            alignItems: 'end',
            gap: 6,
          },
      children: [
        {
          id: 'hud_quickbar_head',
          kind: 'box',
          style: { flexDirection: 'row', alignItems: 'center', gap: 8 },
          children: [
            {
              id: 'hud_quickbar_label',
              kind: 'text',
              text: '快速使用',
              style: { fontSize: 10.5, fontWeight: 'bold', textColor: '#8ba1be' },
            },
            {
              id: 'btn_open_bag',
              kind: 'box',
              pointerEvents: true,
              style: {
                padding: [2, 8, 2, 8],
                bgColor: '#131d2ce0',
                borderColor: '#3BA7FFaa',
                borderWidth: 1,
                borderRadius: 4,
              },
              children: [
                {
                  id: 'btn_open_bag_txt',
                  kind: 'text',
                  text: 'TAB 背包',
                  style: { fontSize: 10, fontWeight: 'bold', textColor: '#6ad2ff' },
                },
              ],
            },
          ],
        },
        {
          id: 'hud_quickbar_row',
          kind: 'box',
          style: {
            flexDirection: 'row',
            gap: 8,
            padding: [7, 10, 6, 10],
            bgColor: '#090e16cc',
            bgColorBottom: '#060a10d8',
            borderColor: '#2a3c54aa',
            borderWidth: 1,
            chamferPx: 10,
          },
          children: quickHudSlots,
        },
      ],
    });

    world.ui.setLayer({
      layerId: LAYER_HUD_QUICKBAR,
      visible: !snap.isOpen,
      zIndex: 12,
      captureInput: false,
      root: {
        id: 'hud_quick_root',
        kind: 'box',
        style: { widthPct: 100, heightPct: 100 },
        children: hudChildren,
      },
    });

    // -----------------------------------------------------------------------
    // Layer 2: Tab Fullscreen Inventory UI (matching inventory_ui_v1 concept)
    // -----------------------------------------------------------------------
    if (!snap.isOpen) {
      world.ui.setLayer({
        layerId: LAYER_FULLSCREEN_INV,
        visible: false,
        zIndex: 100,
        captureInput: false,
        root: null,
      });
      return;
    }

    const drag = state.drag?.active ? state.drag : null;
    const dragCfg = drag ? getCfg(drag.stack.itemId) : undefined;

    const resolveSlotHighlight = (zone: InventoryZone, index: number, stack: InventoryItemStack | null) => {
      const id = slotId(zone, index);
      const isHovered = state.hoveredNodeId === id;
      const isDragSource = drag && drag.from.zone === zone && drag.from.index === index;
      const rarity = stack ? getRarityMeta(stack.rarity) : null;

      let borderColor = rarity ? rarity.color : '#28384ecc';
      let borderWidth = rarity ? 1.8 : 1.1;
      let glowColor = rarity ? rarity.color : '#3BA7FF';
      let glowIntensity = rarity ? 0.52 : 0.0;
      let bgColor = rarity ? rarity.slotBg : '#0e1520e0';

      if (drag && dragCfg) {
        const accepts = slotAcceptsItemType(zone, dragCfg.itemType);
        if (isHovered) {
          borderColor = accepts ? '#39E57A' : '#FF4757';
          borderWidth = 2.4;
          glowColor = accepts ? '#39E57A' : '#FF4757';
          glowIntensity = 0.85;
        } else if (accepts && zone !== 'backpack') {
          borderColor = '#39E57Abb';
          borderWidth = 1.6;
          glowColor = '#39E57A';
          glowIntensity = 0.35;
        }
      } else if (isHovered) {
        borderColor = rarity ? '#ffffff' : '#58b8ff';
        borderWidth = 2.0;
        glowIntensity = rarity ? 0.85 : 0.32;
      }

      if (isDragSource) {
        bgColor = '#0a0f18a0';
        glowIntensity = 0.15;
      }

      return { borderColor, borderWidth, glowColor, glowIntensity, bgColor };
    };

    const buildEquipCard = (
      zone: 'mainWeapon' | 'invention' | 'exoskeleton',
      title: string,
      subtitle: string,
      stack: InventoryItemStack | null,
    ): ScriptUiNode => {
      const id = slotId(zone, 0);
      const cfg = stack ? getCfg(stack.itemId) : undefined;
      const rarity = stack ? getRarityMeta(stack.rarity) : null;
      const hl = resolveSlotHighlight(zone, 0, stack);

      const iconNode: ScriptUiNode = stack && cfg?.iconAsset
        ? {
            id: `${id}:icon_img`,
            kind: 'image',
            image: cfg.iconAsset,
            style: { width: 64, height: 64 },
          }
        : {
            id: `${id}:empty_ico`,
            kind: 'text',
            text: 'EMPTY',
            style: { fontSize: 10.5, fontWeight: 'bold', textColor: '#3f516b' },
          };

      const statusText = stack && cfg
        ? cfg.shield?.enabled
          ? `护盾 ${cfg.shield.maxShield} · 回复 ${cfg.shield.regenPerSecond}/s · 延迟 ${cfg.shield.regenDelay}s`
          : cfg.description.slice(0, 26)
        : `拖入或右键装备「${title}」生效`;

      return {
        id,
        kind: 'box',
        pointerEvents: true,
        style: {
          widthPct: 100,
          height: 98,
          padding: [10, 14, 10, 14],
          flexDirection: 'row',
          alignItems: 'center',
          gap: 14,
          bgColor: hl.bgColor,
          bgColorBottom: '#0a1019f0',
          borderColor: hl.borderColor,
          borderWidth: hl.borderWidth,
          chamferPx: 10,
          glowColor: hl.glowColor,
          glowIntensity: hl.glowIntensity,
        },
        children: [
          {
            id: `${id}:icon_box`,
            kind: 'box',
            style: {
              width: 74,
              height: 74,
              justifyContent: 'center',
              alignItems: 'center',
              bgColor: '#090e16d0',
              borderColor: rarity ? `${rarity.color}88` : '#253347aa',
              borderWidth: 1,
              chamferPx: 7,
            },
            children: [iconNode],
          },
          {
            id: `${id}:info`,
            kind: 'box',
            style: { flexDirection: 'column', flexGrow: 1, gap: 4 },
            children: [
              {
                id: `${id}:head_row`,
                kind: 'box',
                style: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
                children: [
                  {
                    id: `${id}:title`,
                    kind: 'text',
                    text: `${title}  //  ${subtitle}`,
                    style: { fontSize: 11.5, fontWeight: 'bold', textColor: '#8da6c8' },
                  },
                  {
                    id: `${id}:badge`,
                    kind: 'text',
                    text: rarity ? `${rarity.shortTag} · 已生效` : '未装备',
                    style: {
                      fontSize: 10.5,
                      fontWeight: 'bold',
                      textColor: rarity ? rarity.color : '#4e607a',
                    },
                  },
                ],
              },
              {
                id: `${id}:item_name`,
                kind: 'text',
                text: stack ? (cfg?.displayName ?? stack.itemId) : `空置${title}槽位`,
                style: {
                  fontSize: 15,
                  fontWeight: 'bold',
                  textColor: stack ? '#f2f7ff' : '#556782',
                },
              },
              {
                id: `${id}:desc`,
                kind: 'text',
                text: statusText,
                style: {
                  fontSize: 11,
                  textColor: stack ? '#8fd8ff' : '#52627a',
                },
              },
            ],
          },
        ],
      };
    };

    // Quick-Use 4 slots inside fullscreen inventory
    const invQuickNodes: ScriptUiNode[] = [];
    for (let i = 0; i < QUICK_USE_CAPACITY; i++) {
      const stack = snap.quickUse[i];
      const cfg = stack ? getCfg(stack.itemId) : undefined;
      const hl = resolveSlotHighlight('quickUse', i, stack);
      const id = slotId('quickUse', i);
      invQuickNodes.push({
        id: `inv_q_col_${i}`,
        kind: 'box',
        style: { flexDirection: 'column', alignItems: 'center', gap: 5 },
        children: [
          {
            id,
            kind: 'box',
            pointerEvents: true,
            style: {
              width: 60,
              height: 60,
              justifyContent: 'center',
              alignItems: 'center',
              bgColor: hl.bgColor,
              bgColorBottom: '#080d14eb',
              borderColor: hl.borderColor,
              borderWidth: hl.borderWidth,
              chamferPx: 7,
              glowColor: hl.glowColor,
              glowIntensity: hl.glowIntensity,
            },
            children: stack
              ? buildItemVisualChildren(id, stack, cfg, 44, true)
              : [
                  {
                    id: `${id}:empty`,
                    kind: 'text',
                    text: '+',
                    style: { fontSize: 15, textColor: '#3a4c66' },
                  },
                ],
          },
          {
            id: `inv_q_k_${i}`,
            kind: 'box',
            style: {
              minWidth: 20,
              height: 16,
              padding: [0, 5, 0, 5],
              justifyContent: 'center',
              alignItems: 'center',
              bgColor: '#121b28',
              borderColor: '#364a66',
              borderWidth: 1,
              borderRadius: 3,
            },
            children: [
              {
                id: `inv_q_kt_${i}`,
                kind: 'text',
                text: String(i + 1),
                style: { fontSize: 10, fontWeight: 'bold', textColor: '#d9e6f7' },
              },
            ],
          },
        ],
      });
    }

    // 6x6 Main Backpack Grid (36 slots)
    let occupiedCount = 0;
    const backpackNodes: ScriptUiNode[] = [];
    for (let i = 0; i < BACKPACK_CAPACITY; i++) {
      const stack = snap.backpack[i];
      if (stack) occupiedCount++;
      const cfg = stack ? getCfg(stack.itemId) : undefined;
      const hl = resolveSlotHighlight('backpack', i, stack);
      const id = slotId('backpack', i);
      backpackNodes.push({
        id,
        kind: 'box',
        pointerEvents: true,
        style: {
          width: 78,
          height: 74,
          justifyContent: 'center',
          alignItems: 'center',
          bgColor: hl.bgColor,
          bgColorBottom: '#090e16ea',
          borderColor: hl.borderColor,
          borderWidth: hl.borderWidth,
          chamferPx: 7,
          glowColor: hl.glowColor,
          glowIntensity: hl.glowIntensity,
        },
        children: stack
          ? buildItemVisualChildren(id, stack, cfg, 50, true)
          : [],
      });
    }

    // Shield Stats readout panel
    const sh = snap.shield;
    const shieldStatsCard: ScriptUiNode = {
      id: 'inv_shield_stats',
      kind: 'box',
      style: {
        width: 176,
        padding: [10, 12, 10, 12],
        flexDirection: 'column',
        gap: 6,
        bgColor: '#0d1420e6',
        bgColorBottom: '#090e17f0',
        borderColor: sh.active ? '#3BA7FFbb' : '#26354acc',
        borderWidth: 1.2,
        chamferPx: 8,
        glowColor: '#3BA7FF',
        glowIntensity: sh.active ? 0.35 : 0.0,
      },
      children: [
        {
          id: 'sh_stat_title',
          kind: 'text',
          text: '护盾系统 // SHIELD',
          style: { fontSize: 10.5, fontWeight: 'bold', textColor: sh.active ? '#5cd4ff' : '#657892' },
        },
        {
          id: 'sh_stat_max',
          kind: 'text',
          text: sh.active ? `最大值: ${Math.ceil(sh.current)} / ${Math.round(sh.max)}` : '最大值: --',
          style: { fontSize: 12, fontWeight: 'bold', textColor: '#eef6ff' },
        },
        {
          id: 'sh_stat_regen',
          kind: 'text',
          text: sh.active ? `每秒回复: ${sh.regenPerSecond}/s` : '每秒回复: --',
          style: { fontSize: 11, textColor: '#8fc5e8' },
        },
        {
          id: 'sh_stat_delay',
          kind: 'text',
          text: sh.active ? `回复延迟: ${sh.regenDelay.toFixed(1)}s` : '回复延迟: --',
          style: { fontSize: 11, textColor: '#8fc5e8' },
        },
      ],
    };

    const modalRootChildren: ScriptUiNode[] = [
      // Main tactical container
      {
        id: 'inv_frame',
        kind: 'box',
        pointerEvents: true,
        style: {
          width: 1110,
          flexDirection: 'column',
          gap: 14,
          padding: [18, 22, 18, 22],
          bgColor: '#0c121cf2',
          bgColorBottom: '#080c14f6',
          borderColor: '#2d4563cc',
          borderWidth: 1.4,
          chamferPx: 14,
          gridPattern: 0.45,
        },
        children: [
          // Header bar
          {
            id: 'inv_header',
            kind: 'box',
            style: {
              widthPct: 100,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: [0, 2, 10, 2],
            },
            children: [
              {
                id: 'inv_title_group',
                kind: 'box',
                style: { flexDirection: 'row', alignItems: 'center', gap: 12 },
                children: [
                  {
                    id: 'inv_title',
                    kind: 'text',
                    text: '装备与背包',
                    style: { fontSize: 20, fontWeight: 'bold', textColor: '#f3f8ff' },
                  },
                  {
                    id: 'inv_subtitle',
                    kind: 'text',
                    text: 'INVENTORY // LOADOUT',
                    style: { fontSize: 11.5, fontWeight: 'bold', textColor: '#48b8ff' },
                  },
                ],
              },
              {
                id: 'inv_head_right',
                kind: 'box',
                style: { flexDirection: 'row', alignItems: 'center', gap: 12 },
                children: [
                  {
                    id: 'inv_controls_hint',
                    kind: 'text',
                    text: '左键拖拽移动 · 右键快捷装卸 · 拖出面板丢弃到地上',
                    style: { fontSize: 11, textColor: '#8296b2' },
                  },
                  {
                    id: 'btn_close_bag',
                    kind: 'box',
                    pointerEvents: true,
                    style: {
                      padding: [5, 12, 5, 12],
                      bgColor: '#162233',
                      borderColor: '#48b8ffaa',
                      borderWidth: 1,
                      chamferPx: 5,
                    },
                    children: [
                      {
                        id: 'btn_close_bag_txt',
                        kind: 'text',
                        text: 'TAB / ESC 关闭',
                        style: { fontSize: 11, fontWeight: 'bold', textColor: '#d9ecff' },
                      },
                    ],
                  },
                ],
              },
            ],
          },
          // Two-column body
          {
            id: 'inv_body',
            kind: 'box',
            style: {
              widthPct: 100,
              flexDirection: 'row',
              gap: 18,
              alignItems: 'start',
            },
            children: [
              // Left column: Equipment Loadout + Shield Stats + Quick-Use 1-4
              {
                id: 'inv_left_col',
                kind: 'box',
                style: {
                  width: 472,
                  flexDirection: 'column',
                  gap: 12,
                },
                children: [
                  {
                    id: 'loadout_panel',
                    kind: 'box',
                    style: {
                      widthPct: 100,
                      flexDirection: 'column',
                      gap: 10,
                      padding: [12, 14, 14, 14],
                      bgColor: '#0e1522cc',
                      bgColorBottom: '#0a1019dc',
                      borderColor: '#25374ecc',
                      borderWidth: 1,
                      chamferPx: 10,
                    },
                    children: [
                      {
                        id: 'loadout_hdr',
                        kind: 'text',
                        text: '功能装备槽位（放入对应槽位生效）',
                        style: { fontSize: 12, fontWeight: 'bold', textColor: '#9ab4d4' },
                      },
                      buildEquipCard('mainWeapon', '主武器', 'MAIN WEAPON', snap.mainWeapon),
                      buildEquipCard('invention', '发明物', 'INVENTION', snap.invention),
                      buildEquipCard('exoskeleton', '外骨骼', 'EXOSKELETON', snap.exoskeleton),
                    ],
                  },
                  {
                    id: 'bottom_left_row',
                    kind: 'box',
                    style: {
                      widthPct: 100,
                      flexDirection: 'row',
                      gap: 10,
                      alignItems: 'stretch',
                    },
                    children: [
                      shieldStatsCard,
                      {
                        id: 'inv_quick_panel',
                        kind: 'box',
                        style: {
                          flexGrow: 1,
                          flexDirection: 'column',
                          gap: 8,
                          padding: [10, 12, 10, 12],
                          bgColor: '#0d1420e6',
                          bgColorBottom: '#090e17f0',
                          borderColor: '#26354acc',
                          borderWidth: 1,
                          chamferPx: 8,
                        },
                        children: [
                          {
                            id: 'inv_quick_title',
                            kind: 'text',
                            text: '快速使用栏（默认 1–4 键）',
                            style: { fontSize: 10.5, fontWeight: 'bold', textColor: '#8ba8cc' },
                          },
                          {
                            id: 'inv_quick_row',
                            kind: 'box',
                            style: { flexDirection: 'row', gap: 8 },
                            children: invQuickNodes,
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
              // Right column: 6x6 Main Backpack
              {
                id: 'inv_right_col',
                kind: 'box',
                style: {
                  width: 572,
                  flexDirection: 'column',
                  gap: 10,
                  padding: [12, 16, 16, 16],
                  bgColor: '#0e1522cc',
                  bgColorBottom: '#0a1019dc',
                  borderColor: '#25374ecc',
                  borderWidth: 1,
                  chamferPx: 10,
                },
                children: [
                  {
                    id: 'bag_hdr',
                    kind: 'box',
                    style: {
                      widthPct: 100,
                      flexDirection: 'row',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    },
                    children: [
                      {
                        id: 'bag_title',
                        kind: 'text',
                        text: `主背包 6×6  (${occupiedCount} / ${BACKPACK_CAPACITY})`,
                        style: { fontSize: 12.5, fontWeight: 'bold', textColor: '#dce8fa' },
                      },
                      {
                        id: 'bag_warn',
                        kind: 'text',
                        text: '所有类型皆可存放 · 背包内不生效',
                        style: { fontSize: 10.5, textColor: '#7b92b0' },
                      },
                    ],
                  },
                  {
                    id: 'bag_grid',
                    kind: 'box',
                    style: {
                      display: 'grid',
                      gridCols: 6,
                      gridColPx: 78,
                      gridRowPx: 74,
                      gap: 10,
                    },
                    children: backpackNodes,
                  },
                ],
              },
            ],
          },
        ],
      },
    ];

    // Floating Tooltip when hovering an occupied slot (and not dragging)
    if (!drag && state.hoveredNodeId) {
      const hoverRef = parseSlotNodeId(state.hoveredNodeId);
      const hoverStack = hoverRef ? getStackAt(snap, hoverRef) : null;
      if (hoverRef && hoverStack) {
        const cfg = getCfg(hoverStack.itemId);
        const rarity = getRarityMeta(hoverStack.rarity);
        const tipW = 264;
        const tipH = 190;
        const tx = Math.max(12, Math.min(state.viewportW - tipW - 14, state.pointerX + 18));
        const ty = Math.max(12, Math.min(state.viewportH - tipH - 14, state.pointerY + 16));

        const statLines: ScriptUiNode[] = [];
        if (cfg?.shield?.enabled) {
          statLines.push(
            {
              id: 'tip_sh_max',
              kind: 'text',
              text: `• 护盾最大值: ${cfg.shield.maxShield}`,
              style: { fontSize: 11.5, fontWeight: 'bold', textColor: '#5cd8ff' },
            },
            {
              id: 'tip_sh_regen',
              kind: 'text',
              text: `• 每秒回复速度: ${cfg.shield.regenPerSecond} / 秒`,
              style: { fontSize: 11.5, textColor: '#8fd8ff' },
            },
            {
              id: 'tip_sh_delay',
              kind: 'text',
              text: `• 受伤后回复延迟: ${cfg.shield.regenDelay.toFixed(1)} 秒`,
              style: { fontSize: 11.5, textColor: '#8fd8ff' },
            },
          );
        }
        if (cfg?.consumable?.healAmount) {
          statLines.push({
            id: 'tip_cons_hp',
            kind: 'text',
            text: `• 使用恢复生命: +${cfg.consumable.healAmount} HP`,
            style: { fontSize: 11.5, fontWeight: 'bold', textColor: '#39E57A' },
          });
        }
        if (cfg?.consumable?.manaRestore) {
          statLines.push({
            id: 'tip_cons_mp',
            kind: 'text',
            text: `• 使用恢复灵能: +${cfg.consumable.manaRestore} MP`,
            style: { fontSize: 11.5, fontWeight: 'bold', textColor: '#c98aff' },
          });
        }

        const tipStyle: ScriptUiStyle = {
          position: 'absolute',
          left: tx,
          top: ty,
          width: tipW,
          rawPx: true,
          padding: [11, 13, 11, 13],
          flexDirection: 'column',
          gap: 5,
          bgColor: '#0b1019f7',
          bgColorBottom: '#070a10fa',
          borderColor: rarity.color,
          borderWidth: 1.6,
          chamferPx: 8,
          glowColor: rarity.color,
          glowIntensity: 0.45,
          zIndex: 350,
        };

        modalRootChildren.push({
          id: 'inv_tooltip',
          kind: 'box',
          style: tipStyle,
          children: [
            {
              id: 'tip_title',
              kind: 'text',
              text: cfg?.displayName ?? hoverStack.itemId,
              style: { fontSize: 14, fontWeight: 'bold', textColor: '#f5f9ff' },
            },
            {
              id: 'tip_tags',
              kind: 'text',
              text: `${rarity.label}  ·  ${cfg ? ITEM_TYPE_LABELS[cfg.itemType] : ''}  ·  ${
                cfg?.stackable ? `可堆叠 (${hoverStack.quantity}/${cfg.maxStack})` : '不可堆叠'
              }`,
              style: { fontSize: 10.5, fontWeight: 'bold', textColor: rarity.color },
            },
            ...statLines,
            {
              id: 'tip_desc',
              kind: 'text',
              text: cfg?.description ?? '',
              style: { fontSize: 10.5, textColor: '#9eb0c8' },
            },
            {
              id: 'tip_hint',
              kind: 'text',
              text: hoverRef.zone === 'backpack'
                ? '右键快速装备 · 拖出面板丢弃'
                : '右键卸回背包 · Shift+右键丢弃',
              style: { fontSize: 10, textColor: '#6681a3' },
            },
          ],
        });
      }
    }

    // Floating Drag Ghost following cursor
    if (drag) {
      const rarity = getRarityMeta(drag.stack.rarity);
      modalRootChildren.push({
        id: 'inv_drag_ghost',
        kind: 'box',
        style: {
          position: 'absolute',
          left: drag.x - 30,
          top: drag.y - 30,
          width: 60,
          height: 60,
          rawPx: true,
          justifyContent: 'center',
          alignItems: 'center',
          bgColor: rarity.slotBg,
          borderColor: rarity.color,
          borderWidth: 2,
          chamferPx: 7,
          glowColor: rarity.color,
          glowIntensity: 0.8,
          zIndex: 450,
        },
        children: buildItemVisualChildren('drag_ghost', drag.stack, dragCfg, 44, true),
      });
    }

    world.ui.setLayer({
      layerId: LAYER_FULLSCREEN_INV,
      visible: true,
      zIndex: 100,
      captureInput: true,
      root: {
        id: 'inv_backdrop',
        kind: 'box',
        pointerEvents: true,
        style: {
          widthPct: 100,
          heightPct: 100,
          justifyContent: 'center',
          alignItems: 'center',
          bgColor: '#060a10d8',
          bgColorBottom: '#080d16e4',
          gridPattern: 0.72,
        },
        children: modalRootChildren,
      },
    });
  },

  onDestroy({ state, world }) {
    state.unsubUi?.();
    state.unsubUi = null;
    world.ui?.removeLayer(LAYER_HUD_QUICKBAR);
    world.ui?.removeLayer(LAYER_FULLSCREEN_INV);
  },
});
