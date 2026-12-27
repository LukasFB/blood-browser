# The fastest release build

    bench/pgo/build.sh OUT              # two builds, one after the other; writes OUT and OUT.profdata
    bench/pgo/build.sh OUT PROFILE      # only the second build, with an earlier profile

ThinLTO lets small functions of one package be inlined in another. Blood
0.0.21 emits real calls for them otherwise, even with `@inline(always)`:
1,162 call sites of eight one-line accessors in the plain release build,
12 of them in the interpreter's dispatch loop. The profile then says which
paths are hot. `train.mjs` collects it on public material only: 500 pages of
the generated corpus, React, Vue, jQuery and lodash mounted under a generated
stylesheet of 3,000 rules with forced reads, `tests/bench/rows.html`, and the
JavaScript kernels. It fails when one of its own pages reports an error. No
recordings take part.

An old profile stays useful: functions are matched by name, and those that
changed since are compiled without it (Blood prints how many). Make a new one
after large changes, or when that list has hot functions. The profile has to
be collected with ThinLTO too: one from a plain instrumented build was
rejected for the hottest functions and brought nothing.

Measured at b5835864 against main 1ba69338, user-mode hardware counters:

| | instructions | cycles |
|---|---:|---:|
| 25 JavaScript kernels in the browser, geometric mean, code alone | 0.86 | 0.88 |
| the same, with this build (measured one commit earlier) | 0.80 | 0.70 |
| 22 script-heavy recorded pages, sum of medians, code alone | 1.01 | 0.93 |
| the same, with this build (runs of 2) | 0.98 | 0.87 to 0.93 |

The machine must not run anything else meanwhile: the peak is 13 to 14 GB, so
never two builds at once on 16 GB. Plain builds take 2 to 4 minutes on an idle
eight-core VM, these 4 to 7 each. They are for releases and speed
measurements. Use the plain build to develop, and compare two builds only when
both were made the same way.

## Profiling local automation on macOS

The page processes do most of the JavaScript and CSS work. They can retire
without running a normal exit handler. Apple Clang's continuous mode (`%c`)
saves their counters as they run. Use a separate file per process (`%p`)
and a new directory for each instrumented binary. Mixing continuous and
exit-time profiles can produce value-site counter mismatches.

Run the following from the browser checkout in one shell, with the pinned
Blood toolchain on PATH. Use a local Node.js driver that takes the browser
executable as its first argument. Choose a small representative training set
and reserve different cases for timing.

```sh
(
  set -eu
  profile=$(mktemp -d)
  printf 'Private build directory %s\n' "$profile"
  mkdir "$profile/raw"
  export BLOOD_DIRECT_LD=0 BLOOD_CC="$(xcrun --find clang)" BLOOD_QUERY_V2_COLD=1
  export BLOOD_THREADS=12 BLOOD_JOBS=10
  blood build app.main --release --lto thin --pgo generate="$profile/raw" -o "$profile/instrumented"
  LLVM_PROFILE_FILE="$profile/raw/%p%c.profraw" \
    node "$TRAIN_DRIVER" "$profile/instrumented"
  xcrun llvm-profdata merge -o "$profile/run.profdata" "$profile/raw"
  xcrun llvm-profdata show --counts --all-functions "$profile/run.profdata" > "$profile/counts.txt"
  grep -A3 -E 'engine_js.dispatch\$|css_css.right_at\$' "$profile/counts.txt" | cut -c1-160
  blood build app.main --release --lto thin --pgo use="$profile/run.profdata" -o "$profile/blood-browser"
)
```

Set `TRAIN_DRIVER` to the path of your script and run one session at a time.
Check for nonzero counts in the interpreter and style matcher. A successful
merge alone can hide a profile of only the controller. Keep profiles local.
Verify the resulting browser against the smoke suite, then compare the two
uninstrumented builds with the same runner and workload. The raw counters
can take several MiB per process.

### When the training pages only look up missing window names

If `Window_named_get` runs but all the counters for `win_named_element` stay
at zero, the compiler sees no examples of looking up an existing element.
For workloads that use named forms, add this optional command after the
local tests and before the profile merge, from the browser checkout.

```sh
LLVM_PROFILE_FILE="$profile/raw/%p%c.profraw" \
  node bench/pgo/train-window-names.mjs "$profile/instrumented"
```

The generated page checks the form after each insertion and removal, then
checks that detaching it removes the window property. Verify that
`win_named_element` now has nonzero counts. Keep this training page out of
the timed workload and measure both hits and misses on separate pages.
