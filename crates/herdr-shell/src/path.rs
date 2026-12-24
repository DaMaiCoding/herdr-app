//! Native GPUI path materialization.

use gpui::{
    App, Bounds, Element, ElementId, GlobalElementId, InspectorElementId, LayoutId,
    Pixels, Point, Refineable as _, Style, StyleRefinement, Window, point, px,
};

use crate::{
    spec::{BackgroundKind, BackgroundSpec, SpecOp},
    value::{Bridged, scaled_px},
};

#[derive(Clone, Copy)]
enum Coordinate {
    Pixels(f32),
    Percent(f32),
}

impl Coordinate {
    fn parse(value: &Bridged) -> Option<Self> {
        match value {
            Bridged::Number(value) if value.is_finite() => Some(Self::Pixels(*value as f32)),
            Bridged::Str(value) => value
                .strip_suffix('%')
                .and_then(|value| value.parse::<f32>().ok())
                .filter(|value| value.is_finite())
                .map(|value| Self::Percent(value / 100.)),
            _ => None,
        }
    }

    fn resolve(self, start: Pixels, length: Pixels) -> Pixels {
        match self {
            Self::Pixels(value) => start + scaled_px(value),
            Self::Percent(value) => start + length * value,
        }
    }
}

fn command_point(args: &[Bridged], offset: usize, bounds: Bounds<Pixels>) -> Option<Point<Pixels>> {
    let x = Coordinate::parse(args.get(offset)?)?;
    let y = Coordinate::parse(args.get(offset + 1)?)?;
    Some(point(
        x.resolve(bounds.origin.x, bounds.size.width),
        y.resolve(bounds.origin.y, bounds.size.height),
    ))
}

fn axis_aligned(from: Point<Pixels>, to: Point<Pixels>) -> bool {
    const EPSILON: f32 = 0.01;
    let dx = (to.x.as_f32() - from.x.as_f32()).abs();
    let dy = (to.y.as_f32() - from.y.as_f32()).abs();
    dx <= EPSILON || dy <= EPSILON
}

pub(crate) struct NativePath {
    fill: bool,
    background: BackgroundSpec,
    stroke_width: Pixels,
    dash_array: Vec<Pixels>,
    commands: Vec<SpecOp>,
    style: StyleRefinement,
}

impl NativePath {
    pub(crate) fn new(
        fill: bool,
        background: BackgroundSpec,
        stroke_width: f32,
        commands: Vec<SpecOp>,
        style: StyleRefinement,
    ) -> Self {
        let dash_array = commands
            .iter()
            .find_map(|op| match op {
                SpecOp::Method("dash_array", args) => Some(
                    args.iter()
                        .filter_map(|value| value.as_pixels().ok())
                        .collect(),
                ),
                _ => None,
            })
            .unwrap_or_default();
        Self {
            fill,
            background,
            stroke_width: scaled_px(stroke_width),
            dash_array,
            commands,
            style,
        }
    }

    fn background(&self) -> Option<gpui::Background> {
        let color = |value: &str| Bridged::Str(value.to_owned()).as_color().ok();
        let background = match &self.background.kind {
            BackgroundKind::Solid { color: value } => gpui::solid_background(color(value)?),
            BackgroundKind::LinearGradient {
                angle,
                from,
                to,
                color_space,
            } => gpui::linear_gradient(
                *angle,
                gpui::linear_color_stop(color(&from.0)?, from.1),
                gpui::linear_color_stop(color(&to.0)?, to.1),
            )
            .color_space(match color_space.as_str() {
                "oklab" => gpui::ColorSpace::Oklab,
                _ => gpui::ColorSpace::Srgb,
            }),
            BackgroundKind::PatternSlash {
                color: value,
                width,
                interval,
            } => gpui::pattern_slash(color(value)?, *width, *interval),
            BackgroundKind::Checkerboard { color: value, size } => {
                gpui::checkerboard(color(value)?, *size)
            }
        };
        Some(background.opacity(self.background.opacity))
    }

    /// Whether the path is drawn only with horizontal and vertical line
    /// segments. Those edges stay crisp when snapped to the device pixel
    /// grid; curved or diagonal outlines are left at subpixel coordinates so
    /// the rasterizer can antialias them (snapping every vertex of a curve
    /// moves it up to half a pixel off the outline, turning it into a
    /// visible staircase).
    fn pixel_snaps(&self, bounds: Bounds<Pixels>) -> bool {
        let mut start: Option<Point<Pixels>> = None;
        let mut current: Option<Point<Pixels>> = None;
        for command in &self.commands {
            let SpecOp::Method(name, args) = command else {
                continue;
            };
            match *name {
                "move_to" => {
                    let Some(to) = command_point(args, 0, bounds) else {
                        return true;
                    };
                    start = Some(to);
                    current = Some(to);
                }
                "line_to" => {
                    let (Some(from), Some(to)) = (current, command_point(args, 0, bounds)) else {
                        return true;
                    };
                    if !axis_aligned(from, to) {
                        return false;
                    }
                    current = Some(to);
                }
                "close" => {
                    if let (Some(from), Some(to)) = (current, start)
                        && !axis_aligned(from, to)
                    {
                        return false;
                    }
                    current = start;
                }
                "dash_array" => {}
                _ => return false,
            }
        }
        true
    }

    fn build(&self, bounds: Bounds<Pixels>, window: &Window) -> Option<gpui::Path> {
        let snap = self.pixel_snaps(bounds);
        let command_point = |args: &[Bridged], offset, bounds| {
            command_point(args, offset, bounds).map(|p| {
                if snap {
                    p.map(|c| window.pixel_snap(c))
                } else {
                    p
                }
            })
        };
        let mut builder = if self.fill {
            gpui::PathBuilder::fill()
        } else {
            gpui::PathBuilder::stroke(self.stroke_width)
        };
        if !self.dash_array.is_empty() {
            builder = builder.dash_array(&self.dash_array);
        }

        for command in &self.commands {
            let SpecOp::Method(name, args) = command else {
                continue;
            };
            match *name {
                "move_to" => builder.move_to(command_point(args, 0, bounds)?),
                "line_to" => builder.line_to(command_point(args, 0, bounds)?),
                "curve_to" => builder.curve_to(
                    command_point(args, 0, bounds)?,
                    command_point(args, 2, bounds)?,
                ),
                "cubic_bezier_to" => builder.cubic_bezier_to(
                    command_point(args, 0, bounds)?,
                    command_point(args, 2, bounds)?,
                    command_point(args, 4, bounds)?,
                ),
                "arc_to" => builder.arc_to(
                    command_point(args, 0, Bounds::new(point(px(0.), px(0.)), bounds.size))?,
                    args.get(2)?.as_pixels().ok()?,
                    args.get(3)?.is_truthy(),
                    args.get(4)?.is_truthy(),
                    command_point(args, 5, bounds)?,
                ),
                "close" => builder.close(),
                "dash_array" => {}
                _ => {}
            }
        }
        builder.build().ok()
    }
}

impl Element for NativePath {
    type RequestLayoutState = ();
    type PrepaintState = Option<gpui::Path>;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static std::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        let mut style = Style::default();
        style.refine(&self.style);
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        window: &mut Window,
        _: &mut App,
    ) -> Self::PrepaintState {
        self.build(bounds, window)
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        path: &mut Self::PrepaintState,
        window: &mut Window,
        _: &mut App,
    ) {
        if let Some(path) = path.take() {
            if let Some(background) = self.background() {
                window.paint_path(path, background);
            }
        }
    }
}
