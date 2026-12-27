# Transport simulation

- **today**: numbers typed in, never checked (the code we ship)
- **today+quick**: the same numbers, and a lost frame noticed at once
- **typed-power**: speed measured, power typed in (my last proposal)
- **facts-only**: believes what the device reports, never checks
- **measure-only**: asks the device nothing, measures everything
- **facts+measure**: device facts first, corrected by what is measured
- **one-opinion**: the same, but one score per radio, not per device
- **facts+race**: the same, and a small note goes out twice when unsure
- **proposal**: the same, and power read from the radio where its chip says
- **no-battery**: the proposal, never asking whether the phone is charging
- **oracle**: knows the truth (cannot be built)

## Everything drawn at random (600 worlds)

| policy | cost vs. perfect, median | worst tenth | best in | small write p50 | p95 | stuck over 10 s | energy vs. perfect | first minute's waiting |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| today | 3.08x | 11.15x | 2% | 0.13 s | 16.0 s | 11.0% | 0.99x | 2.98x |
| today+quick | 1.53x | 5.27x | 27% | 0.12 s | 10.2 s | 5.1% | 1.01x | 1.62x |
| typed-power | 1.75x | 4.37x | 5% | 0.10 s | 3.5 s | 3.4% | 1.85x | 1.00x |
| facts-only | 2.33x | 9.97x | 5% | 0.10 s | 12.9 s | 9.5% | 1.18x | 2.43x |
| measure-only | 1.48x | 3.36x | 4% | 0.09 s | 3.6 s | 3.4% | 1.59x | 0.96x |
| facts+measure | 1.46x | 3.13x | 4% | 0.09 s | 3.5 s | 3.4% | 1.56x | 0.94x |
| one-opinion | 1.55x | 3.41x | 9% | 0.10 s | 3.7 s | 3.4% | 1.45x | 1.00x |
| facts+race | 1.33x | 2.84x | 24% | 0.08 s | 2.4 s | 3.0% | 1.59x | 0.86x |
| proposal | 1.32x | 2.82x | 7% | 0.08 s | 2.4 s | 3.0% | 1.61x | 0.86x |
| no-battery | 1.49x | 3.14x | 15% | 0.09 s | 2.4 s | 3.0% | 1.47x | 0.88x |
| oracle | 1.00x | 1.00x | 0% | 0.06 s | 2.5 s | 3.1% | 1.00x | 1.00x |

## No transport an app wrote (600 worlds)

| policy | cost vs. perfect, median | worst tenth | best in | small write p50 | p95 | stuck over 10 s | energy vs. perfect | first minute's waiting |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| today | 1.89x | 8.59x | 1% | 0.13 s | 14.3 s | 10.4% | 0.89x | 1.52x |
| today+quick | 1.16x | 2.92x | 32% | 0.12 s | 8.1 s | 4.6% | 0.94x | 0.82x |
| typed-power | 1.33x | 3.39x | 6% | 0.09 s | 3.1 s | 3.2% | 1.74x | 0.67x |
| facts-only | 1.71x | 8.17x | 4% | 0.09 s | 12.8 s | 9.0% | 1.15x | 1.39x |
| measure-only | 1.17x | 2.81x | 4% | 0.08 s | 3.2 s | 3.2% | 1.53x | 0.68x |
| facts+measure | 1.18x | 2.78x | 3% | 0.08 s | 3.1 s | 3.2% | 1.50x | 0.67x |
| one-opinion | 1.19x | 2.77x | 11% | 0.08 s | 3.4 s | 3.2% | 1.44x | 0.70x |
| facts+race | 1.12x | 2.47x | 20% | 0.07 s | 2.1 s | 3.1% | 1.57x | 0.62x |
| proposal | 1.12x | 2.48x | 5% | 0.07 s | 2.1 s | 3.1% | 1.58x | 0.62x |
| no-battery | 1.18x | 2.76x | 14% | 0.08 s | 2.2 s | 3.1% | 1.48x | 0.62x |
| oracle | 1.00x | 1.00x | 0% | 0.06 s | 2.1 s | 2.8% | 1.00x | 1.00x |

## Every transport's author got it wrong (600 worlds)

| policy | cost vs. perfect, median | worst tenth | best in | small write p50 | p95 | stuck over 10 s | energy vs. perfect | first minute's waiting |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| today | 3.52x | 16.06x | 1% | 0.12 s | 13.1 s | 9.7% | 1.24x | 4.15x |
| today+quick | 1.82x | 7.19x | 20% | 0.12 s | 6.0 s | 3.8% | 1.29x | 2.19x |
| typed-power | 2.00x | 4.38x | 6% | 0.10 s | 2.1 s | 2.4% | 2.15x | 1.04x |
| facts-only | 2.69x | 10.43x | 3% | 0.10 s | 12.7 s | 8.7% | 1.20x | 2.83x |
| measure-only | 1.61x | 3.42x | 5% | 0.10 s | 2.3 s | 2.5% | 1.70x | 1.18x |
| facts+measure | 1.57x | 3.40x | 4% | 0.10 s | 2.2 s | 2.4% | 1.66x | 1.11x |
| one-opinion | 1.73x | 4.07x | 9% | 0.11 s | 2.5 s | 2.5% | 1.60x | 1.14x |
| facts+race | 1.42x | 2.85x | 25% | 0.09 s | 1.4 s | 2.0% | 1.75x | 0.97x |
| proposal | 1.44x | 2.91x | 10% | 0.09 s | 1.4 s | 2.0% | 1.74x | 0.91x |
| no-battery | 1.56x | 3.27x | 18% | 0.10 s | 1.3 s | 2.1% | 1.61x | 0.94x |
| oracle | 1.00x | 1.00x | 0% | 0.07 s | 1.3 s | 2.1% | 1.00x | 1.00x |

## Half of the radios report nonsense (600 worlds)

| policy | cost vs. perfect, median | worst tenth | best in | small write p50 | p95 | stuck over 10 s | energy vs. perfect | first minute's waiting |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| today | 3.56x | 16.67x | 1% | 0.14 s | 17.2 s | 11.2% | 1.01x | 3.96x |
| today+quick | 1.81x | 6.35x | 24% | 0.13 s | 10.7 s | 5.2% | 1.03x | 2.30x |
| typed-power | 1.88x | 4.47x | 6% | 0.11 s | 2.2 s | 2.5% | 1.94x | 1.17x |
| facts-only | 3.06x | 12.10x | 3% | 0.13 s | 12.8 s | 8.9% | 1.22x | 3.02x |
| measure-only | 1.55x | 3.60x | 8% | 0.10 s | 2.4 s | 2.6% | 1.65x | 1.25x |
| facts+measure | 1.63x | 3.35x | 4% | 0.10 s | 2.3 s | 2.5% | 1.66x | 1.06x |
| one-opinion | 1.73x | 3.85x | 9% | 0.11 s | 2.6 s | 2.6% | 1.55x | 1.15x |
| facts+race | 1.47x | 2.77x | 24% | 0.09 s | 1.7 s | 2.3% | 1.75x | 0.99x |
| proposal | 1.48x | 2.78x | 7% | 0.09 s | 1.6 s | 2.3% | 1.74x | 1.01x |
| no-battery | 1.61x | 3.49x | 14% | 0.09 s | 1.5 s | 2.2% | 1.63x | 1.05x |
| oracle | 1.00x | 1.00x | 0% | 0.07 s | 1.6 s | 2.3% | 1.00x | 1.00x |

## Links that never lose a frame while they are up (600 worlds)

| policy | cost vs. perfect, median | worst tenth | best in | small write p50 | p95 | stuck over 10 s | energy vs. perfect | first minute's waiting |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| today | 2.52x | 12.04x | 3% | 0.12 s | 14.0 s | 9.2% | 0.95x | 2.65x |
| today+quick | 1.53x | 6.27x | 19% | 0.11 s | 9.0 s | 4.8% | 0.97x | 1.58x |
| typed-power | 1.54x | 3.92x | 6% | 0.07 s | 2.5 s | 3.1% | 1.87x | 0.88x |
| facts-only | 1.92x | 8.99x | 7% | 0.09 s | 12.7 s | 7.8% | 1.16x | 2.16x |
| measure-only | 1.26x | 2.46x | 3% | 0.06 s | 2.8 s | 3.2% | 1.46x | 0.97x |
| facts+measure | 1.24x | 2.43x | 3% | 0.06 s | 2.7 s | 3.2% | 1.47x | 0.93x |
| one-opinion | 1.33x | 2.91x | 10% | 0.07 s | 2.8 s | 3.2% | 1.44x | 0.98x |
| facts+race | 1.17x | 2.17x | 28% | 0.06 s | 2.0 s | 2.8% | 1.51x | 0.85x |
| proposal | 1.17x | 2.19x | 7% | 0.06 s | 2.0 s | 2.8% | 1.52x | 0.85x |
| no-battery | 1.31x | 3.09x | 14% | 0.07 s | 2.0 s | 2.8% | 1.30x | 0.84x |
| oracle | 1.00x | 1.00x | 0% | 0.06 s | 2.2 s | 3.0% | 1.00x | 1.00x |
