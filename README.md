# NPTX

NPTX is a responsive, shape-shifting kinetic audio architecture in which
physical and sonic transformation are intertwined. Its transformation can
be set off by human and non-human actants alike.

By **Florian Goeschke**.

![NPTX: eight plywood triangles joined at the corners, half unfolded, with the strings and motors inside](docs/img/nptx.jpg)

## The sculpture

NPTX builds on Buckminster Fuller's jitterbug:[^1] a flexible icosahedron
of eight rigid triangles that twists into an octahedron when pushed down
and springs back to the icosahedron when released. It is held together by
tensegrity: strings are structural and sonic elements at once. Motors
wind the strings onto spools; changing their length both changes the
shape and shifts the peak frequency of the feedback. The eight faces are
resonator panels, each with its own acoustic character.

Feedback works on several layers:

- **Electroacoustic**: piezos and exciters on the panels form feedback
  loops. Touching or pressing a panel dampens it and pushes the feedback
  to other frequencies.
- **Digital**: DSP resonators in SuperCollider colour the loops; CoFlo[^2] holds them back when they lock onto one
  tone, following their complexity (Random Projection Complexity[^3]).
- **Kinetic**: four motors pull the structure tight or let it loose.

The name is a compressed form of *anaptyxe* (ἀνάπτυξις): unfolding, and,
in linguistics, the insertion of a vowel between two consonants.

## Hardware

- eight triangular plywood panels joined at the corners, strings across
  the structure
- four Dynamixel XL430-W250 motors with spools, on an ESP32
- four piezos and four exciters, a 4-in/4-out audio interface, an amplifier
- SuperCollider on a computer

Parts, wiring and calibration: [docs/HARDWARE.md](docs/HARDWARE.md).
Firmware: `firmware/`. Sound: `sc/`.

## The Weathering app

The sculpture is run by **Weathering**, an app by **Miguel Angel
Crozzoli** ([mCrozzoli/weathering](https://github.com/mCrozzoli/weathering)),
which this repository is forked from and adapts for NPTX. Crozzoli designed
its data handling, algorithms, software and firmware. A sensor box measures
the room (CO₂, temperature, humidity); the app collects the readings over
the hub, turns them into poses, and the four motors wind the strings to
them. Readings are kept in `~/.weathering/shows/`, one folder per show.

- **Online:** <https://floriangoeschke.github.io/nptx/> (Chrome or Edge,
  which can talk to the hub over USB)
- **On the show computer:** double-click `Weathering.command`
- **Without hardware:** `Weathering demo.command` simulates hub, sensor
  and sculpture at 720× speed
- Protocol between app and boards: [docs/PROTOCOL.md](docs/PROTOCOL.md)

Full credits: [CREDITS.md](CREDITS.md).

## Animations

[![Possibility Space 1: the jitterbug inside closest sphere packing, with the octet truss around it](docs/img/possibility-space-1.gif)](https://floriangoeschke.github.io/nptx/animations/possibility-space-1.html)

[Possibility Space 1](https://floriangoeschke.github.io/nptx/animations/possibility-space-1.html):
an interactive study of the jitterbug inside closest sphere packing, driven
by four motors on a central tetrahedron. More in
[docs/animations](docs/animations/README.md).

## Notes

[^1]: R. Buckminster Fuller, in collaboration with E. J. Applewhite, *Synergetics: Explorations in the Geometry of Thinking* (New York: Macmillan, 1975), sec. 460.00. Online edition: <https://rwgrayprojects.com/synergetics/s04/p6000.html>.

[^2]: C. Kiefer, D. Overholt, and A. Eldridge, "Shaping the Behaviour of Feedback Instruments with Complexity-Controlled Gain Dynamics," in *Proceedings of the International Conference on New Interfaces for Musical Expression (NIME)*, 2020, 343–348.

[^3]: C. Kiefer, "Dynamical Complexity Measurement with Random Projection: A Metric Optimised for Realtime Signal Processing," in *Proceedings of the Sound and Music Computing Conference (SMC)*, Stockholm, 2023. <https://sussex.figshare.com/articles/conference_contribution/Dynamical_complexity_measurement_with_random_projection_a_metric_optimised_for_realtime_signal_processing/23496020>.
