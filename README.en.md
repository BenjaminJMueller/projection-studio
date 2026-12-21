# Projection Studio

[Deutsch](README.md) · English

Projection Studio is a tool for 3D projection mapping on macOS and Windows. It determines the pose and optics of each projector from a few point correspondences between a 3D model (OBJ) and the real projected image. On that basis it computes blend masks with brightness compensation, allows fine correction with a grid and freely placed points, and either plays the result itself or hands it over to TouchDesigner.

![Calibrate](docs/screenshots/02-kalibriert.png)

> Beta: Projection Studio was [developed with AI](#developed-with-ai), grew out of one specific installation and has been tried there, but hardly anywhere else. Bugs and gaps are likely, see [Features and limits](#features-and-limits). If it still helps someone with their own project, I'm glad.

Download: [macOS (.dmg, on the latest release page)](https://github.com/BenjaminJMueller/projection-studio/releases/latest) · [Windows, installer (.exe)](https://github.com/BenjaminJMueller/projection-studio/releases/latest/download/Projection-Studio-Setup.exe) · [Windows, portable (.exe)](https://github.com/BenjaminJMueller/projection-studio/releases/latest/download/Projection-Studio-Portable.exe) · [installation notes](#installation)

The interface is in German by default. Switch to English under *View → Language* (Ansicht → Sprache) or in the help popover (?).

## Background

Projection Studio was created for teaching. The starting point was an installation on a vaulted ceiling, driven by TouchDesigner:

- 8 × Epson EB-535W (short throw), projecting via floor mirrors, image flipped in the projector
- large vertical lens offset, 4 projectors in an inner ring around a central column, 4 in an outer ring
- fed from one computer over 2 × 4K, each output split to 4 projectors by a video wall controller (LogiLink HD0054)
- playback of video from 2K upward across all projectors

For teaching, these were the only projectors available. They are rather unsuited to a vaulted ceiling: short-throw lenses with strong distortion towards the edges, a lens offset that puts the whole image on one side of the lens axis, and the detour via mirrors on the floor. The mirrors are needed because the projectors must not be tilted: according to the [user's guide](https://download.epson.com.sg/manuals/EB-535W_User%20Guide.pdf) (section *Installing the Projector*), the projector is to be placed level and parallel to the screen, must not be used on its side, and wall or ceiling mounting requires a dedicated mount. Pointing the projector steeply up at the ceiling is not intended. So the projectors sit level and a mirror directs the image upwards. Projectors with lens shift and a suitable focal length would have made many things easier. So a solution had to be found that works with the equipment at hand.

The software is not tied to this setup. Any geometry available as OBJ can be used. The vault is included as a demo.

## Existing tools

There are a number of established tools for projection mapping, among them:

- camSchnappr and Stoner as TouchDesigner components (camera calibration from point pairs, and 2D warping)
- Kantan Mapper in TouchDesigner for planar mapping
- MadMapper, Resolume Arena, HeavyM and Millumin for mapping and playback, mostly on flat surfaces and simple geometry
- media servers such as disguise, Pixera and Watchout, which cover 3D calibration, blending and playback for large productions
- camera-based auto-calibration, for example from VIOSO or scalable display technologies

## Why a separate tool

None of these fitted the setup above well. With camSchnappr, calibration was time-consuming and hard to reproduce. The distinctive points in the vault lie close together, and without assumptions about the optics the solution became unstable with such points. There was no independent view in which to judge the result. MadMapper did not reach a usable result with mirrors, lens offset and the vault. Media servers and camera-based systems can do this, but are tied to their own hardware and licences and are not appropriate for a teaching installation running TouchDesigner.

This led to the requirements for this tool:

- a calibration that stays stable with few, awkwardly placed points, because lens, lens offset and approximate position enter as prior knowledge
- direct feedback in a 3D view and on the projectors, so it is clear what the solution does
- blending, fine correction and test patterns in one place, without extra components
- a hand-over to TouchDesigner that fits into existing networks
- its own playback, so the installation can run without TouchDesigner
- runs on an ordinary computer under macOS and Windows, understandable for students without prior experience

## Technical approach

### Calibration

Each projector is modelled as a pinhole camera with 9 parameters (rotation, position, focal length, principal point). The solution is a MAP estimate: reprojection error in pixels plus weighted deviations from the lens and position priors, minimised with Levenberg-Marquardt from several starting poses. Mirrored projection is taken into account. The solver runs in a web worker, so the interface stays responsive. Quality is reported as RMS error (fit), positional uncertainty and the spread of the points across the image. The RMS only measures how well the solution hits the points it was fitted to, and with few points or with camera points it stays small even when the image is off in the room. The app therefore leads with the *check error*: for every hand-set point, the deviation the solution would have at that spot without the point (leave-one-out via the leverage, without solving again).

### Blending

For each projector the GPU determines which other projectors hit the same surface. Each projector's share follows the irradiance E ∝ cos(angle of incidence) / (distance² · cos³(off-axis angle)), softened towards the image edges and with adjustable gamma. By default the nearer projector takes precedence in an overlap: the weight of the others falls off exponentially with their extra distance, mixing only where both are about equally far away. Surfaces beyond a limit angle can be excluded. Custom masks enter the same computation as weights (all projectors in one shared texture), so other projectors take over hidden spots.

### Fine correction

Up to three layers per projector. A grid with 2 × 2 to 33 × 33 control points, columns and rows chosen separately, interpolated bicubically (Hermite). Without further edits this equals Catmull-Rom; optionally Bézier handles can be dragged at each grid point to bend the lines. On top come freely placed points anywhere in the image. Each acts through a Wendland kernel with limited reach, and the weights are solved so that every point hits its target exactly. A newly placed point pins the image in place until it is dragged. If the image folds over because of too strong corrections, the app warns.

A third layer is the overlap correction (*Fine correction* → *Overlaps* → *Re-measure …*). Where two projectors overlap, every remaining error shows twice. At each position the camera measures all projectors it can see. Its pose follows from the existing solutions, and every camera pixel hits the model at a spot that is the same for all projectors. The difference between the pixel that really hits this spot and the one where the solution shows its content is fitted as a smooth offset field (control points every 40 projector pixels, bilinear), only in the overlaps and fading out over about 90 px. Grid and free points stay separate; the correction can be switched off and on or removed per projector, and a later measurement replaces it only where the camera measured again. The test image *Show overlap* makes every projector show a fine grid in its colour, without blending: where the images match, the lines coincide. In the simulation (inner ring, four projectors with up to 5 px deviation from the pinhole model each) the offset in the overlaps dropped from 3.7 to 1.1 px; spots the camera does not see stay unchanged.

For output the mapping is inverted: for every output pixel its source position, using Newton's method. In the app this happens in a background thread as a lookup table (coarse while dragging, then 480 × 270 samples, error below 0.2 px) that the GPU interpolates linearly. The cost per frame therefore does not depend on the number of points. For TouchDesigner a GLSL shader is generated with the same values as constants, computing the inverse directly. It matches the app to about 0.001 px.

### Output and playback

One full-screen window per output. Each projector is rendered into its own multisampled render target and then placed into its cell in a single pass together with fine correction and mask. Video is mapped onto the model (top view or model UVs) and can be rotated in 90° steps. All windows follow a shared clock and correct small drift via playback rate, larger drift by seeking.

## Outputs and video wall controllers

The app supports video wall controllers (also called video wall processors) that split one 4K signal into 2 × 2 Full HD signals. In the vault this is one LogiLink HD0054 per output. Comparable devices are made by Matrox (QuadHead2Go for 2 × 2 or 4 side by side, TripleHead2Go for 3 side by side), Datapath, StarTech and Lindy, among others.

Reasons for this approach:

- More projectors on one computer: Typical graphics cards have four outputs, often fewer. With two controllers, eight projectors run from two outputs.
- Same frame timing: The four projectors on one controller receive their images from one shared 4K frame.
- Simple on the software side: To the operating system each controller is a single 4K display. The app opens one full-screen window on it and places the four projector images into the cells.

Under *Set up* the controller mode is chosen per output: *2 × 2*, *2 side by side*, *2 stacked*, *3 side by side*, *4 side by side* or *4 stacked*, or *1 projector* when a projector is connected directly. The quick choice *Direct, one per output* creates up to four HDMI outputs with one projector each, *Via controller* four per output. The projectors of that output are then assigned to the cells in order. If the display resolution does not match the mode, a hint appears next to it. On the controller itself, use the plain mode without bezel correction; overlap and blending are handled by the app.

Displays are assigned from a menu. Outputs open borderless and full screen on the chosen display, on macOS and Windows. The assignment is kept after unplugging or a change of resolution. If a display keeps reconnecting (seen on a MacBook Pro M4 Pro at 4K 60 Hz through the LogiLink HD0054), the app pauses the output on it and shows a notice instead of re-applying full screen over and over. Fix: set the display refresh rate to 30 Hz (macOS: System Settings → Displays), then *Try again*.

For calibration there is also an optional test output. It always shows the currently selected projector full frame, handy when connecting one projector at a time for setup. A permanently connected projector gets a normal HDMI output with *1 projector* instead. With *Mouse follows* the pointer jumps to the right cell automatically, see [Calibrate](#2-calibrate).

## Workflow

The app guides you through four steps, switched at the top centre. The projector list is on the left, the 3D view in the middle, and the projector image with the settings of the current step on the right. Explanations of individual settings sit behind the info icons (i).

### 1. Set up

Load the 3D model (OBJ, units in metres), then set type, mounting, signal resolution, output and cell for each projector. For projectors from the built-in list, throw ratio and lens axis position come from the datasheet; custom types can be created from datasheet values.

Under *Displays*, each HDMI output gets a display and a layout, such as *2 × 2* for a video wall controller. The cells of each output are shown as a small grid. To assign, select a projector on the left and click its cell. If another projector is already there, the two swap places, and the next projector is selected automatically. Eight projectors take eight clicks. Which projector shows which image can be read straight off the ceiling with the *Number* test image under *Output*.

To black out a projector for a moment, for example while testing or calibrating another one, click the display icon next to it in the list on the left (or press *B* for the selected one). ⌥-click or Alt-click (*⇧B*) shows only that projector, a second one turns all back on. This lasts until you quit and changes neither calibration nor blending.

If a projector receives a signal that does not match its panel (e.g. 1920 × 1080 on a 1280 × 800 panel), the *Image mode* setting appears. It has to match the projector's menu (aspect ratio): *Normal / 16:9* shows the whole signal with borders, *Zoom* fills the panel and crops the sides, *Native* shows the pixels 1:1 and crops all round. Calibration, 3D view, preview and blending use the part that is actually visible. A stretched image (*Full*) is not supported because the pixels are then no longer square.

Under *Planning* you can set a projector's position (X, Y, Z in meters), direction, tilt, rotation and throw ratio by hand before it is set up or calibrated. The 3D model then shows its image area and the overlaps with the other projectors, with a dashed outline. *Copy from* takes another projector's values as a start, *Rotate around model center* turns them by 90°, handy for projectors around a column. The plan is stored separately from the calibration: once a projector is calibrated, the model shows the calibration and the plan stays only as a faint outline for comparison. It does not change calibration, blending, outputs or export. *Use as location* takes the planned position as the approximate location for calibration. With a mirror, as for the location, the mirror image of the lens counts.

### 2. Calibrate

For each projector you set points that mark the same spot in the model and in the room. The possible points, i.e. corners and ridges of the model where a click snaps, are shown in the 3D view as small white dots. Hold Alt to pick a free spot instead.

For one point: click a corner in the model. With *Mouse follows* on (mouse icon at the top right of the 3D view, or the switch on the right), the pointer then jumps to the new point on the right projector, also through a video wall controller. The same happens when you click an existing point in the 3D view; clicking a point in the list on the right only selects it, the pointer stays where it is. Drag the crosshair onto the same corner in the room there, fine-tune with the arrow keys (1 px, with ⇧ 10 px, with Alt 0.25 px). The point can also be moved in the preview on the right.

Four points give a first solution, six points spread well over the image are ideal. The projection then appears in colour on the model and as an edge image on the projector, so the result can be checked directly. Points that do not fit are marked red or orange. Dashed blue circles suggest places for further points.

Under *Location* you can set roughly where the projector is, with a tolerance from 10 cm to 2 m. Solutions further away than three times the tolerance are discarded, so implausible positions no longer appear. Easiest: after a good calibration choose *Take over* and set a small tolerance. With a mirror, the mirror image of the lens counts, i.e. the spot behind the mirror. The 3D view shows the range as a sphere. The position can be fine-tuned with the arrows next to the fields or with ↑/↓: 1 cm per step, with ⇧ 10 cm, with Alt 1 mm.

After that a webcam can measure the projector precisely with test patterns, starting from 4 points by hand (see [Calibration with a camera](#calibration-with-a-camera)). Remaining errors, for example from lens distortion, are corrected in the *Fine correction* tab with a grid and freely placed points.

### 3. Blend

Masks are created from all calibrated projectors: soft transitions where images overlap, even brightness across the whole surface, and hidden surfaces that are too steep or only hit at a grazing angle. Transition width, gamma, limit angles and the strength of the brightness compensation are adjustable and take effect immediately, in the preview and on the projectors: each output window builds the masks directly on the GPU, no separate compute step is needed. Meanwhile the 3D view shows how the projectors share the surface: mixed colours by share, blend zones hatched, the centre of each blend as a bright line. The width refers to the visible image, so it behaves the same with *Zoom* and *Native* as with *Normal*. *Overlap* decides who plays a surface hit twice: *Nearer projector* (default, sharper and brighter, no double edges) or *Mix* (both share the whole overlap). Masks are painted in the large projector image: *Hide* is the brush, *Restore* the eraser (Alt swaps), plus brush size, strength and soft edge. Whatever a projector should not show is taken over at full brightness by another one that reaches the spot. Polygon masks remain available for straight edges.

**Black level compensation.** A projector emits some light even for black. Where images overlap this residual light adds up, and dark images show the overlaps as rectangles. *Compensate black* (Blend → Black level, off by default) slightly raises black next to the overlaps: at the edge of a neighbour's image its residual light is faded out mathematically, so the hard edge becomes a gradient (*Transition*). *Equalize* additionally raises everything up to a fraction of the brightest overlap; at 100 % black is the same gray everywhere, and shadows of arches disappear too (a projector raises by at most four times its own residual light). This costs contrast in dark scenes, bright images stay the same. *Black level* is the residual light of a projector as a fraction of its white and is set by eye: in a darkened room show the test image *Black* and increase the slider until the edges disappear. *Area* sets how far the residual light extends beyond the image: *Auto* detects it from the calibration (bars in image mode Normal, digital zoom where the image is smaller than the lit panel), otherwise set it manually as width relative to the image. The compensation applies to playback and the test image Black, is computed once per projector on the GPU (only on change) and costs one texture lookup per frame. Project files without the setting stay unchanged. It is not yet part of the TouchDesigner export.

### 4. Output

The outputs open as borderless full-screen windows on the assigned displays. Test images (edges, grid, white, number) help with checking. *Hide walls* keeps all vertical surfaces of the model (walls, sides of the arches) black, in every test image and in the video, even without masks, so only the ceiling receives an image. Videos play as a playlist across all projectors, mapped from above onto the floor plan (top view) or via the model's texture coordinates. If the video is the wrong way round, it can be rotated in 90° steps under *Rotate*. Audio goes to up to 32 speakers; room tuning aligns delay, level and tone. For TouchDesigner there is an export and a live link (see [TouchDesigner](#touchdesigner)).

<p>
  <img src="docs/screenshots/04-blending.png" width="49%" alt="Blend">
  <img src="docs/screenshots/09-feinkorrektur.png" width="49%" alt="Fine correction">
</p>

Projects are saved automatically, and every step can be undone. On first launch an introduction explains the steps and offers to start with the demo. It can be reopened at any time via *Help* (?) and closed at the top right. The screenshots show the German interface.

## Multiple computers

If one computer's outputs are not enough, other computers on the same network can take over individual outputs.

1. Start the app on all computers. Under *Set up → Multiple computers* choose *Main computer* at the operator's desk and *Output computer* on the others.
2. Output computers find the main computer by themselves (when there is exactly one on the network). Otherwise enter its address by hand. The choice is kept after a restart; an output computer then reconnects by itself.
3. On the main computer, under *Displays*, choose the computer and its display for each output.

The project, masks and every change go live to the output computers. Model and videos are copied once (cache in the app's user folder); until then videos are streamed over the network. Playback runs on a shared clock: each output computer continuously measures its clock offset to the main computer (like NTP) and aligns its videos to it.

### Precise sync

Under Output → Playback, off by default. Each output measures for every video frame when it actually reaches the screen and corrects from that instead of estimating. Costs a few calculations per frame. When on, a delay in ms can be set per HDMI output to compensate fixed differences (e.g. a projector with longer image processing). To adjust: show the edges pattern, play fast motion and change the delay until the edge is steady. Measured in the test VM (`test/e2e/sync-measure.mjs`): the offset to the clock varies between about 7 and 24 ms without, and stays within about 2 ms with; not yet measured on real hardware.

Limits: without hardware genlock the computers can be up to about one frame apart, which can be visible at blend edges with fast motion. Sound only comes from the main computer. Wired LAN is recommended. The app uses TCP 47810, UDP 47811 and TCP 47812 and only accepts connections from the local network, without a password. On first start macOS asks on each computer whether the app may find devices on the local network: choose *Allow* (later under System Settings → Privacy & Security → Local Network). If the macOS firewall is on, the main computer shows an *Allow …* button. On Windows the firewall asks on first start. After an app update macOS may ask again, because the app is not notarised by Apple. Tested on Linux and on a macOS 26 machine at GitHub (two app instances over the LAN address, firewall on), not yet with two separate computers.

## Lights via DMX

Under *Output → Lights* the app controls lights to match the video. Each light takes its colour from an area of the image (as it lies on the model, i.e. with rotation and top view). Pixel lights such as the Ape Labs Tube PIX read a line along which their pixels are spread. Output is Art-Net or sACN.

Setup, for example: computer → network cable → ENTTEC ODE Mk3 → DMX cable (5-pin to 3-pin) → Ape Labs Connect → wireless → lights. No grandMA3 or dmxKey is needed (the dmxKey only outputs DMX together with grandMA3 onPC).

1. In the ODE (web interface) set the port to output and choose Art-Net or sACN and the universe. In the app, under *Lights → DMX network*, set the same and enter the ODE's IP address as target (empty = all devices on the network).
2. In the Connect, set group, DMX mode and start address as in the app. The types in the app match the Ape Labs modes: *7 channels* (red, green, blue, warm white, dimmer, strobe, music), *4 channels*, *8 channels (16 bit)* and Tube PIX with 8, 16 or 32 pixels (red, green, blue, warm white per pixel). 6 Tube PIX with 16 pixels and 12 lights with 7 channels use 468 of 512 channels, so they fit into one universe.
3. *Set up …* opens the video image. At the bottom choose type, count, arrangement (around the centre, along the edge) and group, then *Add*. Addresses are assigned in sequence. Then select a light and drag in the image: a rectangle for simple lights, a line for tubes (the dot marks pixel 1).
4. Turn on *Output lights*. The test colours (white, red, green, blue) help to check the addresses. Master, per-group and per-light dimming.

Saturation boosts colours (averages of large areas otherwise look grey), smoothing calms fast changes, turning off *Brightness from image* takes only the hue from the video. For types with a white channel, the common part of red, green and blue goes to white. Cost: while sending, the main window additionally plays the video invisibly and samples a 160-pixel-wide image 30 times per second. Packets are sent only on change, otherwise once per second. So far only tested with a simulated interface, not yet with an ODE and Connect.

## Features and limits

| | |
|---|---|
| Project file | *.psproj* (JSON inside), double-click opens it in the app (macOS and Windows installer). Older *.json* projects still open and are saved as *.psproj* next to the original. |
| Projectors | up to 16 per project, each can be disabled, freely named groups (e.g. inner ring, outer ring) |
| Outputs | up to 4 HDMI outputs (A to D), each with one directly connected projector or a video wall controller, plus 1 optional test output. Outputs can live on other computers on the network. |
| Controller modes | *1 projector*, *2 × 2*, *2 side by side*, *2 stacked*, *3 side by side*, *4 side by side*, *4 stacked*, *3 × 2*, *3 × 3*. All cells of an output have the same size. |
| Resolution per projector | 1920 × 1080, 1920 × 1200, 1280 × 800, 1280 × 720, 1024 × 768, 3840 × 2160 or the native resolution of the projector type (resolution of the signal) |
| 3D model | OBJ only; materials and textures are ignored. The demo has about 16,000 triangles; much larger models are untested. |
| Projector types | database of verified datasheet values (Epson EB-535W, BenQ MW632ST, Optoma GT1080HDR, Epson EB-L1050U, Panasonic PT-VMZ60), custom types from a datasheet (native resolution, throw ratio, zoom, fixed offset or lens shift), plus generic presets. Lens distortion is not modelled; fine correction compensates the rest. |
| Calibration | by hand from 4 point pairs (6 well-spread points are ideal), then optionally more precisely with a camera and test patterns, see below. Possible points (corners and ridges of the model) are shown in the 3D model. Optionally set the projector's location with a tolerance and the projector's image mode (Normal/16:9, Zoom, Native). |
| Fine correction | grid of 2 to 33 control points per direction, optional Bézier handles, up to 200 free points per projector, overlap correction measured by camera |
| Masks | automatic blending with precedence for the nearer projector, painted or polygon masks, neighbour takes over hidden spots |
| Video | playlist, play/pause with the space bar, *Loop* or *Repeat list*, single playlist videos on an endless loop (repeat symbol in the list, runs until another video is chosen), adjustable frame rate (free, 24, 25, 30, 50, 60), display of the current frame rate. Formats Chromium can play: H.264 and AAC in MP4/MOV, VP8, VP9 and AV1 in WebM/MKV. H.265/HEVC only where the system decodes it in hardware. ProRes, HAP, DXV and image sequences are not supported. A frame may hold briefly between two playlist videos. The achievable resolution depends on decoder and graphics card. The playlist shows each video's codec and a tag *HW* (decoded by the GPU) or *CPU* (software, may stutter), details in the tooltip. *Show media info* overlays codec, resolution, frame rate, data rate and decoding above the 3D view, plus frame rate and dropped frames per output. Recommended: H.264 or HEVC, 8 bit, 4:2:0, constant 30 fps. |
| Audio | the video's soundtrack on up to 32 speakers, up to 32 channels per video, automatic routing (channel 1 to speaker 1 and so on, stereo alternating L/R) or free choice, master and per-channel levels with meters, selectable audio device, sample rate and buffer size. No ASIO: WASAPI on Windows, Core Audio on macOS. |
| Room tuning | sweep over all speakers at several measuring spots, aligns delay, level and tone (up to 8 filters per speaker) for the whole lying area, can be switched on and off. Microphone: smartphone via QR code on the same Wi-Fi, or a measurement microphone on an audio interface. |
| TouchDesigner | export (JSON, masks as PNG, GLSL shader, Python script) and live link via OSC |
| Languages | German (default), English |
| Systems | macOS 11 or later (Apple Silicon and Intel), Windows 10/11 64-bit; graphics card with WebGL 2 |

Tested in the real installation (November 2026): MacBook Pro with M4 Pro, 8 × Epson EB-535W, two HDMI splitters / video wall controllers LogiLink HD0054 (2 × 2 each). Calibration and playback worked there.

Known limitations:

- The Mac app is not signed or notarised by Apple, so the first launch needs a workaround (see below).
- Updates: on Windows with the installer not yet tried on a real computer (macOS: automated test at GitHub). The portable Windows version only updates manually.
- Performance with 8 projectors on 2 × 4K (let alone 16) has not yet been measured on the target machine. The app shows the frame rate per output.
- *Mouse follows* and switching between displays have not yet been tried on real hardware under macOS and Windows.
- The TouchDesigner integration is tested against a mock of the TD API, and only partly on a real installation.
- Camera calibration and room tuning are tested with simulated camera images and recordings, not yet on the real installation.
- Room tuning with a smartphone: phone microphones are inaccurate below about 100 Hz and above 10 kHz, so only the range in between is corrected. The phone asks once about the self-signed certificate when the page is first opened.
- Flat screens also need a (simple) OBJ model.
- Multiple computers: without genlock up to about one frame of offset between computers, sound only from the main computer. Not yet tried with two separate computers on a network.

## Calibration with a camera

A webcam (e.g. Logitech StreamCam) does the fine work. The start is always the points set by hand: first set at least 4 points for the projector; they may be 20 to 30 px off. Then the *Calibrate with camera …* assistant (in *Calibrate*) does this:

1. Aim: The projector shows a checkerboard. The camera is set up firmly (tripod) so that it sees as much of the projector as possible. A sharpness meter with a best-value marker helps with focusing. Without 4 points set by hand there is nothing to measure, and the assistant says why.
2. Measure: Exposure, focus and white balance are locked as far as the camera allows. Then the projector shows stripe patterns one after another (Gray code with inverses). With *Fast measurement* (on by default, per computer) the patterns run at the camera's frame rate instead of waiting the full delay of output, controller, projector and camera after every pattern: the delay is measured once, each camera frame is assigned to a pattern by its arrival time, and frames in a transition are discarded. If clean frames are missing or they are unsteady or without light, the wizard measures this projector normally and tries fast again for the next one; only after two failures in a row does it stay with the normal measurement for this run. If a fast capture is clean but blurred, it is not measured again slowly; the wizard goes straight to helping with focus. During the adjustment, projectors of which the camera sees only little (less than 3 % of its image) do not hold up the measurement with the sharpness check. With *Fast measurement: Always* nothing is re-measured normally: a projector for which the fast measurement was unreliable twice is left out at this position during the adjustment. A step list shows what is done, what is running and what comes next: *Adjust camera*, *Capture patterns* (with a check mark per projector during the global adjustment), *Compute* (with seconds, and its parts during the global adjustment). The first part of the computation (each projector on its own) is spread across the processor cores. With *Camera automatics off* (off by default, per computer) for a camera with fixed exposure, focus and white balance (e.g. a DSLR in manual mode) it is about twice as fast again: the app changes nothing on the camera, measures the delay only until the picture is steady, takes one camera frame per pattern and shows the fine stripes without inverses (compared against the mean of white and black); the three coarsest stripes per direction keep their inverse because stray light in the room matters there. If the camera does adjust after all (white drops again after switching on, or changes by more than 4 % over the measurement), the app automatically measures as it does without the switch.
3. Result: Error, coverage of the projector image (also on the 3D model) and a sharpness map. If the camera does not see everything, add another position. Camera points can be combined with points set by hand.

The camera position does not need to be known: projector and camera are solved together. A projector pixel hits the model at exactly one spot, and the camera has to see that spot at the camera pixel given by the stripe patterns. On the curved vault with the edge between wall and ceiling, only one pose of both devices fits. The measuring camera is modelled with radial distortion (k1, k2): webcams distort by a few percent towards the edge, and without these two values the solution silently spreads that error over camera and projector pose (in the simulation reported 1 to 3 px, actually 9 to 20 px; with k1, k2 below 1 px). The points set by hand are the starting value and the check against the real room: the result shows how far off the camera solution is at them. If they do not fit the solution, they are deselected on *Apply* (right for roughly set points), and the rest only serve as a check and do not pull the solution. Accurately set points are kept with *Keep hand-set points* and count fully (for example when the 3D model differs from the room; the camera only measures light on the surface and cannot detect that). Points set or moved after applying always count fully. If the measurements show distortion of the projector lens, it is modelled as well (in the simulation with four projectors, four positions and 0.5 % distortion: about 10 px error in the room before, below 2 px after). Every additional camera position solves all positions together again, and that makes the biggest difference. In the simulation with 4 rough points (about 21 px error): one position 5 px, two positions 1.7 px, three positions 0.6 px. In the simulated inner ring (projector facing a wall, a shallow vault above) it is about 2 px with three positions; there the global adjustment helps, because the overlaps with the neighbours are added.

Blur is detected from the patterns themselves: fine stripes only have full contrast when camera and projector are in focus, measured at a stripe width that matches the camera distance. If the image is blurry, the camera refocuses briefly and measures again. If that does not help, the assistant pauses, shows the checkerboard and guides you to the focus ring of the projector, with a live meter. Camera movement or lighting changes during the measurement are detected and the measurement is repeated.

### Adjust all projectors

Under *Camera* → *Global adjustment* → *Adjust all …*, all calibrated projectors are improved at once. Rough solutions by hand are enough to start. At each camera position, the assistant first finds out which projectors the camera can see and then measures only those. Ideally the camera sees parts of several projectors and their overlaps. Then all projectors and all positions are solved together. Overlaps then fit each other exactly, and errors no longer carry over from one projector to the next. The result shows, per projector, the error, how far the image moved and how much of it was measured. Hand-set points that do not fit the solution are deselected on *Apply*. In the simulation with four projectors, 5 rough points each (15 to 32 px error) and four positions, the error afterwards was about 1 px for all of them.

In the window, *Measurement* selects whether the projectors are measured *One by one* or *Simultaneously*. With *Simultaneously* the camera can point anywhere: a short pass (white once per projector) finds out which projectors it sees and where. Projectors whose images do not touch in the camera image then show their stripe patterns together, overlapping ones take turns, and projectors the camera cannot see stay dark. Each camera pixel is only attributed to the projector whose area it lies in, so the measured points are the same as when measuring one by one. In the simulation with four projectors in view it took 272 instead of 408 patterns. *Measure overlaps too* uses the same captures to also re-measure the overlaps after the adjustment (see fine correction); on *Apply* the result goes into the fine correction. Both settings apply to the computer; without a choice of your own, measurement is one by one and without overlaps, as before. Choosing *Simultaneously* also turns on *Measure overlaps too*, as long as you have not set that switch yourself.

Limits: every projector needs at least 4 points set by hand, and on a flat surface (a single wall) the projector cannot be determined unambiguously this way. Camera lens distortion is not modelled. How far exposure and focus can be locked depends on camera and system (often limited on macOS); then darken the room.

### Phone as camera

Instead of a plugged-in webcam, a phone (e.g. an iPhone) can be the camera. In the assistant's camera list choose *Phone or iPhone (Wi-Fi)*, scan the QR code with the phone, confirm the certificate warning once and tap *Allow camera*. The image goes from the phone straight to the app via WebRTC, without any server on the internet: phone and computer only need to be on the same Wi-Fi; no internet is needed. The app creates its certificate itself; a real certificate for your own domain would not help offline, because the phone cannot resolve the name without internet. Address and port stay the same, so a page left open on the phone reconnects by itself after closing the assistant or restarting the app. The app locks exposure and focus over the connection as far as the phone's browser allows; otherwise it compensates for auto exposure as with a webcam. The video stream is only used for aiming. The app fetches every measurement image from the phone as a high-quality still, so video compression does not blur the fine stripes; *Quick measure* is therefore skipped with a phone. The check for camera movement compares the position of the image (shift, rotation, scale from 1 pixel) after matching the tone curve, so the phone's exposure and contrast automatics do not count as movement. Mount the phone firmly (tripod), hold it in landscape, keep the page open and the screen on. *Turn screen dark* hides the preview on the phone so it does not light up the room. On macOS an iPhone also appears directly as a regular camera in the list via Continuity Camera.

## Installation

Older builds are under [Releases](https://github.com/BenjaminJMueller/projection-studio/releases). The version number is shown in the *Help* menu.

The Mac app is not notarised by Apple, so macOS blocks it on first launch. On macOS 15 and later, open the app once, close the message, then click *Open Anyway* at the bottom of *System Settings → Privacy & Security*. Up to macOS 14, right-click the app → *Open* is enough. The same instructions are in the DMG as a picture and as a *Read me* file. Alternatively, run this once in Terminal:

```sh
xattr -dr com.apple.quarantine "/Applications/Projection Studio.app"
```

On Windows, SmartScreen may complain. Click *More info* and then *Run anyway*.

### Updates

macOS: *Projection Studio → Check for updates …*, Windows: *Help → Check for updates …*. The app also checks on start, at most once a day; there are no other background requests. If there is a new version, the app downloads it in the background on request, verifies the checksum and then restarts. A card at the bottom right shows the progress with size, speed and time left; the download can also be stopped there. A stopped or interrupted download continues where it left off next time. The project is kept. On macOS the *Open Anyway* step is not needed again. For this the app has to be in the *Applications* folder and started from there. The version number is shown in the DMG window and in the DMG file name.

After an update macOS may ask again for camera, microphone and local network access, because the app is not signed by Apple. Versions up to 1.0.44 do not have the update check yet; update those once by hand.

## TouchDesigner

Under *Output → TouchDesigner → Export …* choose the folder of the `.toe` file. A folder `kalibrierung/` is created there:

```
kalibrierung/
  kalibrierung.json        cameras of all projectors (position, rotation, FOV, lens shift)
  masken/Px.png            blending and custom masks
  feinkorrektur/Px.frag    shader for a GLSL TOP, if a fine correction is set
  apply_calibration.py     script that applies everything
  osc_callbacks.py         counterpart for the live link
```

Put `apply_calibration.py` into a Text DAT in the same network as the cameras, then *Run Script*. The script sets up each camera (the name is set per projector under *Set up*, default `Kamera_Px`) and then checks by itself that the projection is right. With `SETUP_MASKS = True` at the top of the script, it also inserts mask and fine correction after each Render TOP:

```
Projektion_Px → Blend_Px (× Maske_Px) → Fein_Px (GLSL TOP) → …
```

Running the script a second time only updates what is already there.

For the live link, TouchDesigner needs an OSC In DAT on port 7000 with `osc_callbacks.py` as its Callbacks DAT; details are at the top of that file. Then switch on *Live send* under *Output* in the app. From then on every change goes straight to the cameras.

## Developed with AI

Projection Studio was made with artificial intelligence. The code, tests and documentation were written by [Claude Code](https://claude.com/claude-code), an AI coding tool by Anthropic. The idea, the requirements from teaching, the directions for the technical implementation and the design of the interface come from me. I described what the tool should do and how it should be built, tried out intermediate versions, calibrated projectors with it on the real installation and asked for changes.

Every change runs through the same automated tests (see [Development](#development)) on macOS, Windows and Linux, and new versions are tried out on the real installation under a vaulted ceiling. Changes made by the AI are marked as co-authored in the version history. If you find a bug, please open an [issue](https://github.com/BenjaminJMueller/projection-studio/issues).

## Development

With Node.js 22:

```sh
npm install
npm start          # start the app
npm test           # unit tests: solver, export, TD script, OSC, playback, fine correction
npm run test:e2e   # click through the whole app once, screenshots go to test-output/
npm run dist       # build an installer for the current system
```

On Linux without a display, run the E2E test with `xvfb-run -a npm run test:e2e`. It has two parts, `test/e2e/smoke.mjs` (click path) and `test/e2e/camera.mjs` (camera calibration with a simulated camera, parts `einzeln` and `gesamt`), which can also be started on their own. In CI, unit tests and the E2E parts run at the same time on separate machines.

Main folders:

```
src/main/       main process: windows, displays, files, OSC, updates
src/renderer/   interface, 3D view, preview, blending, solver in a worker
src/output/     full-screen window per output (scene, fine correction and mask on the GPU)
src/core/       solver, export, OSC
src/shared/     project format, masks, playback, warp grid, translation
examples/       demo vault
td/             scripts for TouchDesigner
test/           tests and test video
```

## Licence

[PolyForm Noncommercial 1.0.0](LICENSE): use, modification and sharing are allowed for noncommercial purposes, e.g. teaching, research, personal use, or by charitable organisations and public institutions. Commercial use only by arrangement. three.js is MIT-licensed.

© 2026 Prof. Dr.-Ing. Benjamin Müller
