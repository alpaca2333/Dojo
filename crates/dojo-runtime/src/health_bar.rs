use bevy::{prelude::*, ui::UiTargetCamera};

const BAR_WIDTH: f32 = 64.0;
const BAR_HEIGHT: f32 = 7.0;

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
                Node {
                    position_type: PositionType::Absolute,
                    display: Display::None,
                    width: Val::Px(BAR_WIDTH),
                    height: Val::Px(BAR_HEIGHT),
                    padding: UiRect::all(Val::Px(1.0)),
                    ..default()
                },
                BackgroundColor(Color::srgba(0.04, 0.04, 0.06, 0.95)),
                UiTargetCamera(camera),
            ))
            .id();
        let fill = commands
            .spawn((
                ChildOf(root),
                Node {
                    width: Val::Percent(fraction * 100.0),
                    height: Val::Percent(100.0),
                    ..default()
                },
                BackgroundColor(Color::srgb(0.36, 0.88, 0.30)),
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
    anchors: Query<(&GlobalTransform, &InheritedVisibility)>,
    ui_scale: Res<UiScale>,
    mut nodes: Query<&mut Node>,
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
        let Ok(mut root) = nodes.get_mut(bar.root) else {
            continue;
        };
        let screen_pos = (|| {
            if !camera.is_active {
                return None;
            }
            let (anchor, visible) = anchors.get(bar.anchor).ok()?;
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
        if let Some(pos) = screen_pos {
            let left = Val::Px((pos.x - BAR_WIDTH / 2.0).round());
            let top = Val::Px((pos.y - BAR_HEIGHT).round());
            if root.display != Display::Flex || root.left != left || root.top != top {
                root.display = Display::Flex;
                root.left = left;
                root.top = top;
            }
        } else if root.display != Display::None {
            root.display = Display::None;
        }
        if let Ok(mut fill) = nodes.get_mut(bar.fill) {
            let width = Val::Percent(bar.fraction * 100.0);
            if fill.width != width {
                fill.width = width;
            }
        }
    }
}
