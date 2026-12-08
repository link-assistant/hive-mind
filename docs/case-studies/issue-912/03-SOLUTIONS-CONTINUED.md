# Proposed Solutions, continued

[Solutions 1–10](03-SOLUTIONS.md) cover service supervision, cleanup and basic monitoring.

## Solution 11: Monit -- Process and Resource Monitoring

**Complexity**: Low
**Addresses**: Service auto-restart, resource threshold alerts and actions
**Recommended**: Optional (complement to systemd)

### Description

Monit is an open-source process monitoring daemon that checks service health at configurable intervals and can automatically restart failed services, send alerts, and trigger actions when resource thresholds are crossed.

### Implementation

Install and configure:

```bash
sudo apt install monit
sudo systemctl enable --now monit
```

Create `/etc/monit/conf.d/hive-mind`:

```
# Monitor the telegram bot process
check process hive-telegram-bot matching "telegram-bot.mjs"
  start program = "/usr/bin/systemctl start hive-telegram-bot"
  stop program = "/usr/bin/systemctl stop hive-telegram-bot"
  if memory > 800 MB for 3 cycles then restart
  if cpu > 90% for 5 cycles then restart
  if 5 restarts within 5 cycles then timeout

# Monitor system resources
check system $HOST
  if loadavg (5min) > 8 then alert
  if memory usage > 80% for 4 cycles then alert
  if swap usage > 20% for 4 cycles then alert

# Monitor /tmp disk usage
check filesystem tmp with path /tmp
  if space usage > 80% then exec "/home/hive/scripts/cleanup.sh"
  if space usage > 95% then exec "/home/hive/scripts/aggressive-cleanup.sh"
```

### Advantages

- Lightweight (1-2% CPU/memory)
- Built-in web UI on port 2812 for status monitoring
- Resource-threshold-based actions that systemd alone does not provide
- Alert integration (email, custom scripts)

### Disadvantages

- Additional dependency to install and maintain
- Some overlap with systemd restart functionality
- Configuration syntax is unique and requires learning

### References

- [Monit Official Documentation](https://mmonit.com/monit/documentation/monit.html)
- [Monit Configuration Examples](https://mmonit.com/wiki/Monit/ConfigurationExamples)

## Solution 12: Resource Watchdog Service

**Complexity**: Medium
**Addresses**: Disk cleanup, RAM cleanup (threshold-based)
**Recommended**: Optional

### Description

A custom watchdog script that runs as a systemd service, continuously monitoring disk and memory usage and taking automated action when thresholds are crossed. This fills the gap between passive cron cleanup (scheduled) and reactive OOM killing (too late).

### Implementation

Create `/home/hive/scripts/resource-watchdog.sh`:

```bash
#!/bin/bash
# Resource Watchdog - runs as systemd service
DISK_THRESHOLD=80  # percent
MEM_THRESHOLD=80   # percent
CHECK_INTERVAL=30  # seconds

LOG_FILE="/var/log/hive-watchdog.log"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" >> "$LOG_FILE"
}

log "Resource watchdog started"

while true; do
    # Check disk
    DISK_PCT=$(df /tmp --output=pcent | tail -1 | tr -d ' %')
    if [ "$DISK_PCT" -gt "$DISK_THRESHOLD" ]; then
        log "Disk threshold exceeded: ${DISK_PCT}%"
        # Remove oldest solver directories first
        find /tmp -maxdepth 1 -name "gh-issue-solver-*" -type d \
            -printf '%T+ %p\n' | sort | head -5 | cut -d' ' -f2- | \
            xargs rm -rf 2>/dev/null
    fi

    # Check memory
    MEM_PCT=$(free | awk '/Mem:/ {printf "%.0f", $3/$2*100}')
    if [ "$MEM_PCT" -gt "$MEM_THRESHOLD" ]; then
        log "Memory threshold exceeded: ${MEM_PCT}%"
        # Kill oldest node solve processes
        pkill -f --oldest "solve.mjs" 2>/dev/null || true
    fi

    sleep "$CHECK_INTERVAL"
done
```

Create `/etc/systemd/system/resource-watchdog.service`:

```ini
[Unit]
Description=Hive Mind Resource Usage Watchdog
After=network.target

[Service]
Type=simple
User=hive
ExecStart=/home/hive/scripts/resource-watchdog.sh
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
chmod +x /home/hive/scripts/resource-watchdog.sh
sudo systemctl daemon-reload
sudo systemctl enable --now resource-watchdog
```

### Advantages

- Continuous monitoring (30-second intervals vs 30-minute cron)
- Threshold-based actions (proactive, not just scheduled)
- Custom logic for determining what to clean/kill

### Disadvantages

- Custom code to maintain
- Requires careful threshold tuning to avoid killing legitimate work
- Overlap with Monit (which provides similar functionality out of the box)

## Solution 13: Supervisord (Alternative Process Manager)

**Complexity**: Low-Medium
**Addresses**: Service auto-restart
**Recommended**: Optional (if not using systemd)

### Description

Supervisord is a process control system for UNIX written in Python. It monitors and controls managed processes, restarting them on crash. It is an alternative to systemd for environments where systemd is not available or preferred.

### Implementation

```bash
sudo apt install supervisor
```

Create `/etc/supervisor/conf.d/hive-telegram-bot.conf`:

```ini
[program:hive-telegram-bot]
command=/usr/bin/node /home/hive/hive-mind/src/telegram-bot.mjs
directory=/home/hive/hive-mind
user=hive
autostart=true
autorestart=true
startretries=3
stderr_logfile=/var/log/hive-telegram-bot.err.log
stdout_logfile=/var/log/hive-telegram-bot.out.log
environment=NODE_ENV="production"
```

```bash
sudo supervisorctl reload
sudo supervisorctl status
```

### Advantages

- Does not require root for process management (user-level daemon possible)
- Simple INI-style configuration
- Good for managing multiple application processes

### Disadvantages

- Largely redundant with systemd on modern Linux
- Additional Python dependency
- Less integrated with system logging than systemd

## Solution 14: incron -- Event-Driven File Cleanup

**Complexity**: Medium
**Addresses**: Disk cleanup (real-time, event-driven)
**Recommended**: Optional

### Description

incron triggers commands based on filesystem events (file creation, modification, deletion) using the Linux inotify kernel subsystem. Unlike cron which runs on a schedule, incron reacts in real-time.

### Implementation

```bash
sudo apt install incron
echo "hive" | sudo tee /etc/incron.allow
```

Edit incrontab (`incrontab -e`):

```
# Monitor /tmp for new solver directories
/tmp IN_CREATE /home/hive/scripts/on-tmp-create.sh $@/$#

# Auto-reload bot config when .env changes
/home/hive/hive-mind/.env IN_CLOSE_WRITE systemctl restart hive-telegram-bot
```

### Advantages

- Real-time response to filesystem events
- No polling overhead
- Can trigger cleanup immediately after solve commands finish

### Disadvantages

- More complex to configure correctly
- Risk of event loops if handlers write to watched directories
- inotify watch limits may be reached on busy systems

### References

- [incron GitHub](https://github.com/ar-/incron)
- [ArchWiki: Incron](https://wiki.archlinux.org/title/Incron)

## Solution 15: Kubernetes Liveness Probes and Resource Limits

**Complexity**: High
**Addresses**: Service auto-restart, resource isolation
**Recommended**: No (for single-server setups; yes if Kubernetes already in use)

### Description

Kubernetes provides health probes (liveness, readiness, startup) that detect when a container is stuck and trigger automatic restarts. Per-pod resource limits enforce CPU and memory boundaries using cgroups.

### Implementation

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: hive-telegram-bot
spec:
  replicas: 1
  template:
    spec:
      containers:
        - name: hive-telegram-bot
          image: hive-mind:latest
          resources:
            requests:
              memory: '256Mi'
              cpu: '250m'
            limits:
              memory: '1Gi'
              cpu: '1000m'
          livenessProbe:
            httpGet:
              path: /healthz
              port: 8080
            initialDelaySeconds: 30
            periodSeconds: 10
            failureThreshold: 3
```

### Advantages

- Industry-standard container orchestration
- Built-in health checking and auto-healing
- Resource limits per container

### Disadvantages

- Significant operational overhead for a single-server setup
- Requires container image builds and registry
- k3s reduces overhead but is still more complex than bare-metal solutions

### References

- [Kubernetes: Configure Liveness Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/)
- [Kubernetes: Resource Management](https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/)

## Solution Comparison Matrix

| Solution                 | Auto-Restart |  Disk Cleanup   |   RAM Cleanup    |  CPU Control   | Process Cleanup | Complexity |     Dependencies     |
| ------------------------ | :----------: | :-------------: | :--------------: | :------------: | :-------------: | :--------: | :------------------: |
| 1. systemd service       |     Yes      |       No        |        No        |       No       |       No        |    Low     |         None         |
| 2. Docker Compose        |     Yes      |       No        |     Partial      |      Yes       |       Yes       |   Medium   |        Docker        |
| 3. Cron cleanup          |      No      |       Yes       |        No        |       No       |       Yes       |    Low     |         None         |
| 4. systemd-tmpfiles      |      No      |       Yes       |        No        |       No       |       No        |    Low     |         None         |
| 5. Safe reboot           |     Yes      |       Yes       |       Yes        |      Yes       |       Yes       |   Medium   |         None         |
| 6. PM2                   |     Yes      |       No        |        No        |       No       |       No        |   Medium   |         PM2          |
| 7. earlyoom/systemd-oomd |      No      |       No        |       Yes        |       No       |       Yes       |    Low     |     earlyoom pkg     |
| 8. OOM score tuning      |      No      |       No        |  Yes (priority)  |       No       |       No        |    Low     |         None         |
| 9. cgroups via systemd   |      No      |       No        | Yes (hard limit) |      Yes       | Yes (TasksMax)  |   Medium   |         None         |
| 10. logrotate            |      No      |   Yes (logs)    |        No        |       No       |       No        |    Low     | None (pre-installed) |
| 11. Monit                |     Yes      | Yes (threshold) | Yes (threshold)  |     Alert      |      Alert      |    Low     |      monit pkg       |
| 12. Resource watchdog    |      No      | Yes (threshold) | Yes (threshold)  |       No       |       Yes       |   Medium   |         None         |
| 13. Supervisord          |     Yes      |       No        |        No        |       No       |       No        | Low-Medium |    supervisor pkg    |
| 14. incron               |      No      | Yes (real-time) |        No        |       No       |       No        |   Medium   |      incron pkg      |
| 15. Kubernetes           |     Yes      |       No        |  Yes (eviction)  | Yes (throttle) |       Yes       |    High    |      Kubernetes      |

## Recommended Combination

For a comprehensive solution on a small-to-medium server, combine these tiers:

### Tier 1: Essential (Recommended for all setups)

1. **systemd service** (Solution 1) for telegram bot auto-restart
2. **Cron cleanup jobs** (Solution 3) for periodic resource cleanup
3. **systemd-tmpfiles** (Solution 4) for automated /tmp management
4. **earlyoom** (Solution 7) for proactive OOM prevention
5. **OOM score tuning** (Solution 8) to protect critical services during OOM
6. **logrotate** (Solution 10) for log file management

### Tier 2: Recommended Enhancements

7. **cgroups via systemd** (Solution 9) for per-service resource isolation
8. **Safe reboot script** (Solution 5) for weekly maintenance (optional)

### Tier 3: Advanced (Choose based on infrastructure)

9. **Monit** (Solution 11) if you need threshold-based alerting and web UI
10. **Docker Compose** (Solution 2) if already using Docker
11. **Kubernetes** (Solution 15) only if Kubernetes is already in use

This combination provides:

- Automatic bot restart on boot and crash
- Regular cleanup of disk, processes, and log files
- Proactive OOM protection with prioritized process killing
- Per-service resource isolation via cgroups
- Mostly native Linux tools with minimal additional dependencies
- Predictable maintenance windows
