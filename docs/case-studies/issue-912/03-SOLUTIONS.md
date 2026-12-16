# Proposed Solutions

## Overview

This document presents multiple solutions to address the auto-cleanup and service auto-restart requirements. Solutions are organized by complexity and can be combined for a comprehensive approach.

## Solution 1: systemd Service for Telegram Bot (RECOMMENDED)

**Complexity**: Low
**Addresses**: Service restart after reboot
**Recommended**: Yes

### Description

Create a systemd service unit that starts the `hive-telegram-bot` automatically on boot and restarts it if it crashes.

### Implementation

Create `/etc/systemd/system/hive-telegram-bot.service`:

```ini
[Unit]
Description=Hive Mind Telegram Bot
Documentation=https://github.com/link-assistant/hive-mind
After=network.target

[Service]
Type=simple
User=hive
WorkingDirectory=/home/hive/hive-mind
ExecStart=/usr/bin/node /home/hive/hive-mind/src/telegram-bot.mjs
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal
SyslogIdentifier=hive-telegram-bot

# Environment variables (adjust paths as needed)
Environment=NODE_ENV=production
EnvironmentFile=-/home/hive/hive-mind/.env

# Resource limits (optional)
MemoryMax=1G
CPUQuota=100%

[Install]
WantedBy=multi-user.target
```

### Setup Commands

```bash
# Create the service file
sudo nano /etc/systemd/system/hive-telegram-bot.service

# Reload systemd
sudo systemctl daemon-reload

# Enable the service (starts on boot)
sudo systemctl enable hive-telegram-bot

# Start the service now
sudo systemctl start hive-telegram-bot

# Check status
sudo systemctl status hive-telegram-bot

# View logs
sudo journalctl -u hive-telegram-bot -f
```

### Advantages

- Native Linux solution, no additional dependencies
- Automatic restart on failure
- Proper logging via journald
- Resource limits can be configured
- Easy to manage with standard systemctl commands

### Disadvantages

- Requires root access to set up
- Configuration is system-specific

## Solution 2: Docker Compose with Restart Policies (RECOMMENDED)

**Complexity**: Medium
**Addresses**: Service restart, resource isolation
**Recommended**: Yes (if Docker already in use)

### Description

Deploy the telegram bot in a Docker container with `restart: unless-stopped` or `restart: always` policy.

### Implementation

Update or create `docker-compose.yml`:

```yaml
version: '3.8'

services:
  hive-telegram-bot:
    build: .
    container_name: hive-telegram-bot
    restart: unless-stopped
    environment:
      - NODE_ENV=production
    env_file:
      - .env
    volumes:
      - ./data:/app/data
    # Optional resource limits
    deploy:
      resources:
        limits:
          memory: 1G
          cpus: '1.0'
    healthcheck:
      test: ['CMD', 'node', '-e', 'process.exit(0)']
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 40s

  # Optional: Run solve commands in isolated containers
  solve-runner:
    build: .
    container_name: hive-solve-runner
    restart: 'no' # Don't auto-restart solve commands
    profiles:
      - solve # Only starts with: docker compose --profile solve run solve-runner
    environment:
      - NODE_ENV=production
    env_file:
      - .env
    volumes:
      - /tmp:/tmp
    # Automatic cleanup when container stops
    init: true # Ensures proper process cleanup
```

### Setup Commands

```bash
# Start the bot
docker compose up -d hive-telegram-bot

# View logs
docker compose logs -f hive-telegram-bot

# Restart
docker compose restart hive-telegram-bot

# Stop
docker compose down
```

### With Restart Policy Details

| Policy           | Behavior                                                                |
| ---------------- | ----------------------------------------------------------------------- |
| `no`             | Never restart                                                           |
| `always`         | Always restart, even if manually stopped (restarts after reboot too)    |
| `unless-stopped` | Restart unless manually stopped (won't restart after reboot if stopped) |
| `on-failure`     | Only restart if container exits with non-zero code                      |

### Advantages

- Container isolation limits resource impact
- `--init` flag properly reaps zombie processes
- Easy to add health checks
- Portable configuration

### Disadvantages

- Requires Docker installation
- Slight overhead compared to native
- Volume mounting needed for persistent data

## Solution 3: Cron-Based Cleanup Jobs (RECOMMENDED)

**Complexity**: Low
**Addresses**: Disk cleanup, process cleanup
**Recommended**: Yes

### Description

Use cron jobs to periodically clean up `/tmp` directories and orphaned processes.

### Implementation

Create `/home/hive/scripts/cleanup.sh`:

```bash
#!/bin/bash
# Hive Mind Cleanup Script
# Run via cron to clean up accumulated resources

set -e

LOG_FILE="/var/log/hive-cleanup.log"
MAX_DIR_AGE_HOURS=24
TIMESTAMP=$(date '+%Y-%m-%d %H:%M:%S')

log() {
    echo "[$TIMESTAMP] $1" >> "$LOG_FILE"
}

log "Starting cleanup..."

# 1. Clean up old working directories in /tmp
log "Cleaning old working directories..."
find /tmp -maxdepth 1 -name "gh-issue-solver-*" -type d -mmin +$((MAX_DIR_AGE_HOURS * 60)) -exec rm -rf {} \; 2>/dev/null || true
DIRS_CLEANED=$(find /tmp -maxdepth 1 -name "gh-issue-solver-*" -type d 2>/dev/null | wc -l)
log "Remaining working directories: $DIRS_CLEANED"

# 2. Clean up orphaned Chrome processes (from Playwright MCP)
log "Checking for orphaned Chrome processes..."
CHROME_COUNT=$(pgrep -f "chrome-headless" 2>/dev/null | wc -l || echo 0)
if [ "$CHROME_COUNT" -gt 10 ]; then
    log "Found $CHROME_COUNT Chrome processes, killing old ones..."
    pkill -f "chrome-headless" 2>/dev/null || true
    sleep 5
    pkill -9 -f "chrome-headless" 2>/dev/null || true
    log "Chrome cleanup complete"
fi

# 3. Clean up npm cache directories
log "Cleaning npm cache directories..."
find /tmp -maxdepth 1 -name "npm-*" -type d -mmin +60 -exec rm -rf {} \; 2>/dev/null || true

# 4. Clean up playwright temp directories
log "Cleaning playwright temp directories..."
find /tmp -maxdepth 1 -name "playwright*" -type d -mmin +60 -exec rm -rf {} \; 2>/dev/null || true

# 5. Report disk usage
DISK_USAGE=$(df -h /tmp | tail -1 | awk '{print $5}')
log "Current /tmp usage: $DISK_USAGE"

# 6. Report memory usage
MEM_USAGE=$(free -m | awk '/Mem:/ {printf "%.1f%%", $3/$2*100}')
log "Current memory usage: $MEM_USAGE"

# 7. Count zombie processes
ZOMBIE_COUNT=$(ps aux | grep -c ' Z' || echo 0)
if [ "$ZOMBIE_COUNT" -gt 5 ]; then
    log "Warning: $ZOMBIE_COUNT zombie processes detected"
fi

log "Cleanup complete"
```

### Crontab Entry

```bash
# Edit crontab
crontab -e

# Add these lines:

# Run cleanup every 30 minutes
*/30 * * * * /home/hive/scripts/cleanup.sh

# Daily aggressive cleanup at 3 AM
0 3 * * * /home/hive/scripts/aggressive-cleanup.sh
```

### Aggressive Cleanup Script

Create `/home/hive/scripts/aggressive-cleanup.sh`:

```bash
#!/bin/bash
# Aggressive cleanup - runs daily during maintenance window

LOG_FILE="/var/log/hive-cleanup.log"
TIMESTAMP=$(date '+%Y-%m-%d %H:%M:%S')

log() {
    echo "[$TIMESTAMP] $1" >> "$LOG_FILE"
}

log "Starting aggressive cleanup..."

# Check if any solve commands are running
SOLVE_COUNT=$(pgrep -f "solve.mjs" 2>/dev/null | wc -l || echo 0)

if [ "$SOLVE_COUNT" -gt 0 ]; then
    log "Warning: $SOLVE_COUNT solve commands running, skipping aggressive cleanup"
    exit 0
fi

# Clean ALL working directories (regardless of age)
log "Removing all working directories..."
rm -rf /tmp/gh-issue-solver-* 2>/dev/null || true

# Kill all orphaned node processes older than 2 hours
log "Killing old node processes..."
for pid in $(ps -eo pid,etimes,comm | grep node | awk '$2 > 7200 {print $1}'); do
    kill -15 "$pid" 2>/dev/null || true
done

# Force GC on node processes (if any are still running)
log "Cleanup complete"
```

### Advantages

- Simple to implement and understand
- No additional dependencies
- Customizable timing and aggressiveness
- Works with existing infrastructure

### Disadvantages

- Not real-time - runs on schedule
- Requires root for some operations
- Log management needed

## Solution 4: systemd-tmpfiles Configuration (RECOMMENDED)

**Complexity**: Low
**Addresses**: Disk cleanup
**Recommended**: Yes

### Description

Configure systemd-tmpfiles to automatically clean working directories after a shorter period than the default 10 days.

### Implementation

Create `/etc/tmpfiles.d/hive-mind.conf`:

```
# Hive Mind temporary files configuration
# Clean gh-issue-solver directories after 1 day
D /tmp/gh-issue-solver-* 0755 hive hive 1d

# Clean playwright temp directories after 1 hour
D /tmp/playwright* 0755 - - 1h

# Clean npm temp directories after 1 hour
D /tmp/npm-* 0755 - - 1h

# Clean chromium temp directories after 1 hour
D /tmp/chromium-* 0755 - - 1h
```

### Format Explanation

```
Type Path Mode User Group Age
D    /tmp/xyz 0755 hive hive 1d

Type:
  d = create directory
  D = create and clean directory
  x = exclude from cleaning (ignore)
  X = exclude from cleaning including subdirs

Age:
  s = seconds
  m = minutes
  h = hours
  d = days
  w = weeks
```

### Activate Configuration

```bash
# Create the configuration file
sudo nano /etc/tmpfiles.d/hive-mind.conf

# Test the configuration
sudo systemd-tmpfiles --clean --dry-run

# Apply immediately
sudo systemd-tmpfiles --clean

# Check timer status
systemctl status systemd-tmpfiles-clean.timer
```

### Default Timer Schedule

The `systemd-tmpfiles-clean.timer` runs:

- 15 minutes after boot
- Then daily (every 24 hours)

To run more frequently, override the timer:

```bash
# Create override
sudo systemctl edit systemd-tmpfiles-clean.timer

# Add:
[Timer]
OnUnitActiveSec=1h
```

### Advantages

- Native systemd mechanism
- Works automatically without additional scripts
- Integrates with system logging
- Can be customized per-directory

### Disadvantages

- Only cleans based on file age, not other criteria
- Runs on timer, not real-time
- Configuration syntax can be confusing

## Solution 5: Safe Reboot Mechanism

**Complexity**: Medium
**Addresses**: Safe reboot timing
**Recommended**: Optional

### Description

Implement a mechanism to safely reboot the server only when no solve/hive commands are running.

### Implementation

Create `/home/hive/scripts/safe-reboot.sh`:

```bash
#!/bin/bash
# Safe reboot script - only reboots when no solve commands running

LOG_FILE="/var/log/hive-cleanup.log"
LOCKFILE="/var/run/hive-safe-reboot.lock"
MAX_WAIT_HOURS=2

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

# Check for existing lock
if [ -f "$LOCKFILE" ]; then
    log "Safe reboot already in progress, exiting"
    exit 0
fi

# Create lock file
touch "$LOCKFILE"
trap "rm -f $LOCKFILE" EXIT

log "Safe reboot initiated, waiting for commands to finish..."

# Wait for solve commands to finish
WAIT_START=$(date +%s)
MAX_WAIT_SECONDS=$((MAX_WAIT_HOURS * 3600))

while true; do
    SOLVE_COUNT=$(pgrep -f "solve.mjs" 2>/dev/null | wc -l || echo 0)
    HIVE_COUNT=$(pgrep -f "hive.mjs" 2>/dev/null | wc -l || echo 0)
    TOTAL=$((SOLVE_COUNT + HIVE_COUNT))

    if [ "$TOTAL" -eq 0 ]; then
        log "No commands running, proceeding with reboot"
        break
    fi

    ELAPSED=$(($(date +%s) - WAIT_START))
    if [ "$ELAPSED" -gt "$MAX_WAIT_SECONDS" ]; then
        log "Max wait time exceeded, $TOTAL commands still running. Aborting."
        exit 1
    fi

    log "Waiting for $TOTAL commands to finish (waited ${ELAPSED}s)..."
    sleep 60
done

# Perform cleanup before reboot
log "Running pre-reboot cleanup..."
/home/hive/scripts/aggressive-cleanup.sh

# Reboot
log "Rebooting system..."
sudo reboot
```

### Schedule Weekly Safe Reboot

```bash
# Add to crontab
# Weekly safe reboot on Sunday at 4 AM
0 4 * * 0 /home/hive/scripts/safe-reboot.sh
```

### Advantages

- Ensures no work is lost during reboot
- Combines cleanup with reboot
- Can be scheduled for maintenance windows

### Disadvantages

- Reboot may be delayed indefinitely if commands always running
- Requires coordination with systemd service for bot restart

## Solution 6: Process Manager (PM2) Alternative

**Complexity**: Medium
**Addresses**: Process management, auto-restart
**Recommended**: Optional (if not using systemd)

### Description

Use PM2 (Node.js process manager) to manage the telegram bot and other Node.js services.

### Implementation

```bash
# Install PM2 globally
npm install -g pm2

# Start the bot with PM2
pm2 start /home/hive/hive-mind/src/telegram-bot.mjs --name "hive-telegram-bot"

# Enable startup script (runs on boot)
pm2 startup

# Save current process list
pm2 save

# View status
pm2 status

# View logs
pm2 logs hive-telegram-bot

# Restart
pm2 restart hive-telegram-bot
```

### PM2 Ecosystem File

Create `ecosystem.config.js`:

```javascript
module.exports = {
  apps: [
    {
      name: 'hive-telegram-bot',
      script: './src/telegram-bot.mjs',
      cwd: '/home/hive/hive-mind',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
```

### Advantages

- Node.js native process manager
- Built-in log management
- Easy clustering support
- Good monitoring dashboard (pm2 monit)

### Disadvantages

- Additional dependency
- Not as integrated as systemd
- Requires separate installation

## Solution 7: earlyoom / systemd-oomd -- Userspace OOM Protection (RECOMMENDED)

**Complexity**: Low
**Addresses**: RAM cleanup, system stability
**Recommended**: Yes

### Description

`earlyoom` is a lightweight daemon (~2 MiB memory) that monitors available memory 10 times per second and kills the highest `oom_score` process before the kernel OOM killer triggers. The kernel OOM killer activates very late (often when the system is already frozen), while earlyoom acts proactively at a configurable threshold. `systemd-oomd` is systemd's built-in alternative using Linux Pressure Stall Information (PSI).

### Implementation (earlyoom)

```bash
# Install earlyoom
sudo apt install earlyoom

# Enable and start
sudo systemctl enable --now earlyoom
```

Configure at `/etc/default/earlyoom`:

```bash
EARLYOOM_ARGS="-m 5 -r 60 --avoid '(^|/)(init|sshd|hive-telegram-bot)$' --prefer '(^|/)(chrome|node.*solve)$'"
```

Key flags:

- `-m 5`: Trigger when free memory falls below 5%
- `-r 60`: Log memory status every 60 seconds
- `--avoid`: Never kill these processes (protect the bot and system services)
- `--prefer`: Kill these first (Chrome and solve workers are expendable)

### Implementation (systemd-oomd alternative)

Add to any systemd service unit:

```ini
[Service]
ManagedOOMMemoryPressure=kill
ManagedOOMMemoryPressureLimit=80%
```

### Advantages

- Prevents system freezes caused by OOM before the kernel can react
- Configurable process priority (protect critical services, sacrifice workers)
- Minimal resource footprint
- earlyoom: single package install, no additional configuration needed

### Disadvantages

- earlyoom: kills processes based on heuristics, which may occasionally kill the wrong process
- systemd-oomd: requires cgroups v2 and PSI support (Linux 4.20+)

### References

- [earlyoom GitHub](https://github.com/rfjakob/earlyoom)
- [systemd-oomd documentation](https://www.freedesktop.org/software/systemd/man/latest/systemd-oomd.service.html)

## Solution 8: Linux OOM Score Tuning

**Complexity**: Low
**Addresses**: RAM cleanup prioritization
**Recommended**: Yes (complement to other solutions)

### Description

The Linux kernel's OOM killer assigns each process a "badness score" based on memory usage. The `oom_score_adj` parameter (-1000 to +1000) allows manual adjustment of this score. By protecting critical services (like the telegram bot) and marking expendable processes (like solve workers), you ensure the right processes die first during memory pressure.

### Implementation

In the systemd service unit for the bot:

```ini
[Service]
# Protect the telegram bot from OOM killer (-900 makes it very unlikely to be killed)
OOMScoreAdjust=-900
```

For solve worker processes, use a wrapper:

```bash
#!/bin/bash
# solve-wrapper.sh - Run solve with high OOM score
echo 500 > /proc/self/oom_score_adj
exec node /home/hive/hive-mind/src/solve.mjs "$@"
```

Optional system-level tuning:

```bash
# Prevent memory overcommit (stricter allocation)
sudo sysctl -w vm.overcommit_memory=0

# Make persistent
echo "vm.overcommit_memory=0" | sudo tee -a /etc/sysctl.d/99-hive-mind.conf
```

### Advantages

- Zero additional dependencies (kernel feature)
- Ensures critical services survive OOM events
- Can be added with a single line in the systemd unit file

### Disadvantages

- Only affects behavior during OOM events, not proactive cleanup
- Does not prevent memory pressure from building up

### References

- [Linux OOM Killer Guide (Last9)](https://last9.io/blog/understanding-the-linux-oom-killer/)
- [Oracle: How to Configure the Linux OOM Killer](https://www.oracle.com/technical-resources/articles/it-infrastructure/dev-oom-killer.html)

## Solution 9: cgroups Resource Limits via systemd

**Complexity**: Medium
**Addresses**: CPU, RAM, and process isolation per service
**Recommended**: Yes

### Description

Linux cgroups (control groups) limit, account for, and isolate resource usage (CPU, memory, disk I/O, PIDs) of process collections. systemd provides native cgroup integration through service unit directives, requiring no additional tools.

### Implementation

Enhanced systemd service unit with cgroup limits:

```ini
[Service]
# Memory: hard limit, swap limit, high watermark
MemoryMax=1G
MemorySwapMax=0
MemoryHigh=768M

# CPU: 100% = 1 full CPU core
CPUQuota=100%

# Process count limit (prevents fork bombs)
TasksMax=100
```

For running solve commands in transient cgroup-limited scopes:

```bash
# Run a solve command with resource limits
systemd-run --user -u solve-task-$(date +%s) \
  -p CPUQuota=100% \
  -p MemoryMax=512M \
  -p TasksMax=50 \
  node /home/hive/hive-mind/src/solve.mjs "$@"
```

### Advantages

- Strong isolation without Docker
- Native systemd integration (just add directives to unit files)
- Prevents any single process from consuming all system resources
- `TasksMax` prevents fork bombs from exhausting the process table

### Disadvantages

- Requires understanding of cgroup hierarchy
- Limits may cause legitimate processes to be OOM-killed if set too low
- `systemd-run` approach adds complexity for ad-hoc commands

### References

- [Red Hat: Setting Resource Limits with Control Groups](https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/8/html/managing_monitoring_and_updating_the_kernel/setting-limits-for-applications_managing-monitoring-and-updating-the-kernel)
- [iximiuz Labs: Controlling Process Resources with cgroups](https://labs.iximiuz.com/tutorials/controlling-process-resources-with-cgroups)

## Solution 10: logrotate for Log File Management (RECOMMENDED)

**Complexity**: Low
**Addresses**: Disk cleanup (log files)
**Recommended**: Yes (baseline requirement)

### Description

logrotate is a standard Linux utility that automatically rotates, compresses, and removes log files. It is pre-installed on virtually all Linux distributions and prevents log-driven disk exhaustion.

### Implementation

Create `/etc/logrotate.d/hive-mind`:

```
/var/log/hive-*.log {
    daily
    rotate 7
    compress
    delaycompress
    missingok
    notifempty
    maxage 30
    size 100M
    create 660 hive hive
    postrotate
        systemctl reload hive-telegram-bot > /dev/null 2>&1 || true
    endscript
}

/home/hive/hive-mind/logs/*.log {
    weekly
    rotate 4
    compress
    missingok
    notifempty
    maxsize 50M
}
```

### Test Configuration

```bash
# Dry run to verify configuration
sudo logrotate -d /etc/logrotate.d/hive-mind

# Force rotation to test
sudo logrotate -f /etc/logrotate.d/hive-mind
```

### Advantages

- Pre-installed on all major Linux distributions
- Declarative configuration
- Compresses old logs automatically
- Prevents any single log file from consuming disk space

### Disadvantages

- Only manages log files, not other types of disk waste
- Runs on schedule (daily by default), not real-time

### References

- [Better Stack: Complete Guide to logrotate](https://betterstack.com/community/guides/logging/how-to-manage-log-files-with-logrotate-on-ubuntu-20-04/)
- [Datadog: How to Manage Log Files Using logrotate](https://www.datadoghq.com/blog/log-file-control-with-logrotate/)

[Continue with solutions 11–15 and the comparison matrix](03-SOLUTIONS-CONTINUED.md).
