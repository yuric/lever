//! The Lever wordmark: five block letters (`l e v e r`) on the 234 x 42 unit grid the app's
//! wordmark slots share (new-session page, first-launch splash, connect screen, About). Each letter
//! is 24 units wide on a 30 unit pitch, centred in the grid (`LEFT` = 45), and never overlaps
//! another block, so translucent fills stay even.

/// Width of the grid every wordmark slot draws into, in logo units.
pub const WIDTH: f32 = 234.0;
/// Height of the grid, in logo units.
pub const HEIGHT: f32 = 42.0;

/// The mark's blocks as `(x, y, w, h, counter)` in logo units; `counter` is a counter's lower half
/// (drawn in the weaker colour). Lever's letters have none, the flag stays for the shared draw code.
pub const RECTS: [(f32, f32, f32, f32, bool); 20] = [
    // l
    (51., 0., 6., 30., false), (45., 30., 24., 6., false),
    // e
    (75., 6., 24., 6., false), (75., 12., 6., 24., false), (93., 12., 6., 6., false), (81., 18., 18., 6., false), (81., 30., 18., 6., false),
    // v
    (105., 6., 6., 18., false), (123., 6., 6., 18., false), (111., 24., 6., 6., false), (117., 24., 6., 6., false), (114., 30., 6., 6., false),
    // e
    (135., 6., 24., 6., false), (135., 12., 6., 24., false), (153., 12., 6., 6., false), (141., 18., 18., 6., false), (141., 30., 18., 6., false),
    // r
    (165., 6., 6., 30., false), (171., 6., 18., 6., false), (183., 12., 6., 6., false),
];

/// One closed outline per letter (even-odd), for the stroke-drawn splash.
pub const PATHS: [&str; 5] = [
    "M51 0H57V30H69V36H45V30H51V0Z",
    "M75 6H99V24H81V30H99V36H75V6ZM81 12H93V18H81V12Z",
    "M105 6H111V24H123V6H129V24H123V30H120V36H114V30H111V24H105V6Z",
    "M135 6H159V24H141V30H159V36H135V6ZM141 12H153V18H141V12Z",
    "M165 6H189V18H183V12H171V36H165V6Z",
];
