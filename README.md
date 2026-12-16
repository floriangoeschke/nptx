# NPTX · Weathering

NPTX is a responsive, shape-shifting kinetic audio architecture in which
physical and sonic transformation are intertwined. In *Weathering* it is
combined with Dark Sonification[^1] as a 3-D auditory display: the air of
a room, collected over weeks, slowly unfolds the sculpture.

By **Florian Goeschke** (sculpture, feedback architecture, motors) and
**Miguel Angel Crozzoli** (data, dark sonification software).
Online: **<https://mcrozzoli.github.io/weathering/>** (the demo runs
without hardware). Step by step, from nothing to a running installation:
**[docs/GUIDE.pdf](docs/GUIDE.pdf)**.

## The sculpture

NPTX builds on Buckminster Fuller's jitterbug:[^2] a flexible icosahedron
of eight rigid triangles that twists into an octahedron when pushed down
and springs back to the icosahedron when released. It
is held together by tensegrity: strings are structural and sonic elements
at once. Motors wind the strings onto spools; changing their length both
changes the shape and shifts the peak frequency of the feedback. The
eight faces are resonator panels, each with its own acoustic character.

Feedback works on several layers:

- **Electroacoustic**: piezos and exciters on the panels form feedback
  loops. Touching or pressing a panel dampens it and pushes the feedback
  to other frequencies.
- **Digital**: DSP resonators in SuperCollider, inspired by Alberto de
  Campo's *Polyharpye* ([xCoAx 2020](https://2020.xcoax.org/adc/)),
  colour the loops; CoFlo[^3] holds them back when they lock onto one
  tone, following their complexity (Random Projection Complexity[^4]).
- **Kinetic**: the motors pull the structure tight or let it loose,
  driven by the data.

The name is a compressed form of *anaptyxe* (ἀνάπτυξις): unfolding, and,
in linguistics, the insertion of a vowel between two consonants.

## How it fits together

```
 Sensor box ──radio──▶ Hub ══USB══ Computer (this app: keeps the show, runs the data)
 ESP32 + SCD30         ESP32         │
 (CO₂, T, RH)            │           └─ SuperCollider ─ 4-in/4-out sound card ─▶ 4 piezos + 4 exciters
                         └──radio──▶ Sculpture: ESP32 + 4 Dynamixel XL430 motors winding the strings
```

Three ESP32 boards talk over ESP-NOW. Every one to five minutes the
sensor box sends CO₂, temperature and humidity; the app keeps every
reading. At 06:00 and 18:00 the whole record is read again through the
chosen lens (SOM, PCA, k-means, IForest, or an MLP you teach) and the
four motors take the new shape. The sculpture is closed at the start and
opens over the length of the show. It stays silent until someone touches
it.

## Start

1. **Install the boards once**: open the app → **Boards** → plug each
   ESP32 in by USB → install *Sensor box*, *Hub*, *Sculpture*
   ([docs/HARDWARE.md](docs/HARDWARE.md)).
2. **Calibrate the sculpture once**: **Boards → Sculpture motors** →
   *Set slack here* with the structure open, then *Set closed* per string.
3. **Power the sensor box and the sculpture, plug in the hub, and
   double-click `Weathering live sound.command`** (or `Weathering.command`
   without the panels' sound). Three green dots: hub, sensor, sculpture.

No hardware? Double-click `Weathering demo.command`: a pretend room and
sculpture at twelve hours a minute.

The show lives in `~/.weathering/shows/<name>/` as three plain files
(`readings.csv`, `runs.jsonl`, `show.json`); a closed page or a restart
loses nothing.

## For developers

```bash
python3 -m venv .venv && .venv/bin/pip install pyserial pytest
node --test tests/js/*.test.mjs      # protocol, room, pipeline, twin, fake hub
.venv/bin/python -m pytest           # app end to end, firmware contract, sound (headless)
.venv/bin/python -m app --fake 720   # local app with the pretend hub
tools/build_firmware.sh              # rebuild app/static/firmware/ after editing firmware/
```

`app/` local app (Python) · `app/static/` the page (= GitHub Pages) ·
`firmware/` the three ESP32 sketches · `sc/weathering_sound.scd` the
sound · `docs/PROTOCOL.md` boards ⇄ app. Who and what:
[CREDITS.md](CREDITS.md).

## Notes

[^1]: Miguel Angel Crozzoli, *Dark Sonification*, Intelligent Instruments Lab, <https://iil.is/research/darksonification>.

[^2]: R. Buckminster Fuller, in collaboration with E. J. Applewhite, *Synergetics: Explorations in the Geometry of Thinking* (New York: Macmillan, 1975), sec. 460.00. Online edition: <https://rwgrayprojects.com/synergetics/s04/p6000.html>.

[^3]: C. Kiefer, D. Overholt, and A. Eldridge, "Shaping the Behaviour of Feedback Instruments with Complexity-Controlled Gain Dynamics," in *Proceedings of the International Conference on New Interfaces for Musical Expression (NIME)*, 2020, 343–348.

[^4]: C. Kiefer, "Dynamical Complexity Measurement with Random Projection: A Metric Optimised for Realtime Signal Processing," in *Proceedings of the Sound and Music Computing Conference (SMC)*, Stockholm, 2023. <https://sussex.figshare.com/articles/conference_contribution/Dynamical_complexity_measurement_with_random_projection_a_metric_optimised_for_realtime_signal_processing/23496020>.
