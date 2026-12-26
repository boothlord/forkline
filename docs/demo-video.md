# Forkline demo video script

Target length: 2 minutes 30 seconds. Hard limit is 3 minutes.
Narration is written in short sentences on purpose. Read it slowly.
If a take goes wrong, stop and record again. The demo takes about
25 seconds, so retakes are cheap.

## Before recording

1. Plug in the charger. Close Chrome and anything heavy.
2. Clean up machines left from earlier runs so RAM is free:

   ```bash
   export VIRTAX_API=192.168.1.32
   export VIRTAX_API_KEY=$(cat ~/virtax-cluster/.virtax-state/api-key)
   ~/.local/bin/vx machine list
   ```

   Stop and remove old demo machines (`vx machine stop ID`, then
   `vx machine remove ID --disks all`).
3. Open a terminal, make the font big (Ctrl and + a few times), and
   run `clear`. The judges must be able to read the output table.
4. Never show the API key on screen. The commands below read it from
   the file, so it never appears.
5. Record the screen with your usual recorder. Test 10 seconds first
   and check the audio level.

## Script

### 0:00 to 0:25, the problem (terminal empty, or README on screen)

Say:

> This is Forkline. It is a branching runtime for AI agents, built on
> Virtax. When an agent wants to try a risky fix, it usually has one
> shot. If the fix breaks the machine, the state is gone. Forkline
> changes that. It captures a point of the live machine, forks
> branches from the same memory, and lets each branch try a different
> strategy.

### 0:25 to 0:50, the setup

Show: type the demo command, do not press Enter yet.

```bash
cd ~/forkline
FORKLINE_CONCURRENCY=2 VIRTAX_API=192.168.1.32 VIRTAX_API_KEY=$(cat ~/virtax-cluster/.virtax-state/api-key) npm run demo:real
```

Say:

> This demo runs on my own Virtax cluster, one laptop. The source
> machine runs a broken service. The service has a counter in memory.
> The counter is the proof. If a branch restarts the service, the
> counter resets. Only a branch that inherits the running memory can
> keep counting.

### 0:50 to 1:20, run it

Press Enter. While it runs, say:

> Forkline captures the machine, then forks three branches.
> Branch one kills the service. Branch two restarts it. Branch three
> repairs it in place. Every branch runs with egress off, so a bad
> strategy cannot reach the network. Verification checks two things:
> the service is healthy, and the counter is past the capture
> baseline.

Then stay quiet until the table prints.

### 1:20 to 1:55, read the result

Point at the table. Say, adjusting the numbers to what your run
actually printed:

> Here is the result. Capture took under a second. Each fork took a
> few hundred milliseconds. The kill branch is rejected, the service
> is unreachable. The restart branch is healthy, but its counter is
> back at one, so it is rejected too. The repair branch wins. Its
> counter continued from the baseline. That only happens if the
> branch inherited the source machine's running memory. This is not a
> container restart.

### 1:55 to 2:30, how it works and close

Show: the README, or `src/forkline.ts` in an editor. Say:

> Under the hood, Forkline uses the Virtax TypeScript SDK. It
> captures a point, copies the boot disk, and resumes branches from
> that point. It sets egress off at creation and again before the
> strategy runs, because forks do not inherit egress policy. Losers
> are removed, cleanup is guaranteed on timeout or abort, and every
> phase emits an audit event with timings. The winner stays running,
> and the point is kept, so rollback is one call away.
>
> Forkline. Git for a running computer. The repo is public, and the
> fake demo runs with one command, no cluster needed.

## After recording

1. Watch the whole video once. Check the table is readable and the
   counter numbers match what you said.
2. Check the length is under 3 minutes.
3. Upload it where the submission form asks, then submit the repo
   link and the video link together.
