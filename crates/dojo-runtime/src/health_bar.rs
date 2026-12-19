use crate::mesh_overlay::UnselectableOverlay;
use bevy::{
    prelude::*,
    ui::{UiTargetCamera, UiTransform, Val2},
};

const BAR_WIDTH: f32 = 64.0;
const BAR_HEIGHT: f32 = 7.0;

const BG_NORMAL: Color = Color::srgba(0.04, 0.04, 0.06, 0.95);
const FILL_NORMAL: Color = Color::srgb(0.36, 0.88, 0.30);
const BG_UNSELECTABLE: Color = Color::srgba(0.10, 0.12, 0.16, 0.42);
const FILL_UNSELECTABLE: Color = Color::srgba(0.68, 0.76, 0.86, 0.48);

#[derive(Component)]
pub(crate) struct HealthBarRoot;

#[derive(Component)]
pub(crate) struct HealthBarFill;

pub(crate) struct HealthBar {
    pub root: Entity,
    fill: Entity,
    anchor: Entity,
    height: f32,
    fraction: f32,
}

impl HealthBar {
    pub fn spawn(
        commands: &mut Commands,
        camera: Entity,
        anchor: Entity,
        height: f32,
        fraction: f32,
    ) -> Self {
        let root = commands
            .spawn((
                HealthBarRoot,
                Node {
                    position_type: PositionType::Absolute,
                    left: Val::Px(0.0),
                    top: Val::Px(0.0),
                    width: Val::Px(BAR_WIDTH),
                    height: Val::Px(BAR_HEIGHT),
                    padding: UiRect::all(Val::Px(1.0)),
                    ..default()
                },
                UiTransform::IDENTITY,
                Visibility::Hidden,
                BackgroundColor(BG_NORMAL),
                UiTargetCamera(camera),
            ))
            .id();
        let fill = commands
            .spawn((
                HealthBarFill,
                ChildOf(root),
                Node {
                    width: Val::Percent(fraction * 100.0),
                    height: Val::Percent(100.0),
                    ..default()
                },
                BackgroundColor(FILL_NORMAL),
            ))
            .id();
        Self {
            root,
            fill,
            anchor,
            height,
            fraction,
        }
    }

    pub fn update(&mut self, height: f32, fraction: f32) {
        self.height = height;
        self.fraction = fraction;
    }
}

pub(crate) fn project_health_bars(
    pie_slot: Res<super::PieWorldSlot>,
    cameras: Query<(&Camera, &GlobalTransform)>,
    anchors: Query<(&GlobalTransform, &InheritedVisibility, Has<UnselectableOverlay>)>,
    ui_scale: Res<UiScale>,
    mut roots: Query<
        (&mut Visibility, &mut UiTransform, &mut BackgroundColor),
        (With<HealthBarRoot>, Without<HealthBarFill>),
    >,
    mut fills: Query<
        (&mut Node, &mut BackgroundColor),
        (With<HealthBarFill>, Without<HealthBarRoot>),
    >,
) {
    let Some(pie) = &pie_slot.active else {
        return;
    };
    if pie.health_bars.is_empty() {
        return;
    }
    let Ok((camera, camera_transform)) = cameras.get(pie.camera_entity) else {
        return;
    };
    for bar in pie.health_bars.values() {
        let anchor_info = anchors.get(bar.anchor).ok();
        let unselectable = anchor_info.is_some_and(|(_, _, u)| u);
        let screen_pos = (|| {
            if !camera.is_active {
                return None;
            }
            let (anchor, visible, _) = anchor_info?;
            if !visible.get() {
                return None;
            }
            let viewport = camera.logical_viewport_rect()?;
            let pixel = camera
                .world_to_viewport(
                    camera_transform,
                    anchor.translation() + Vec3::Y * bar.height,
                )
                .ok()?;
            viewport
                .contains(pixel)
                .then_some((pixel - viewport.min) / ui_scale.0.max(f32::EPSILON))
        })();
        let target_bg = if unselectable { BG_UNSELECTABLE } else { BG_NORMAL };
        if let Ok((mut vis, mut ui_tx, mut bg)) = roots.get_mut(bar.root) {
            if let Some(pos) = screen_pos {
                let target_tx = Val2::px(
                    (pos.x - BAR_WIDTH / 2.0).round(),
                    (pos.y - BAR_HEIGHT).round(),
                );
                if *vis != Visibility::Inherited {
                    *vis = Visibility::Inherited;
                }
                if ui_tx.translation != target_tx {
                    ui_tx.translation = target_tx;
                }
            } else if *vis != Visibility::Hidden {
                *vis = Visibility::Hidden;
            }
            if bg.0 != target_bg {
                bg.0 = target_bg;
            }
        }
        let target_fill = if unselectable {
            FILL_UNSELECTABLE
        } else {
            FILL_NORMAL
        };
        if let Ok((mut fill, mut bg)) = fills.get_mut(bar.fill) {
            let width = Val::Percent(bar.fraction * 100.0);
            if fill.width != width {
                fill.width = width;
            }
            if bg.0 != target_fill {
                bg.0 = target_fill;
            }
        }
    }
}
