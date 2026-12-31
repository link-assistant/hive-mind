import { sampleDockerContainersCpu } from '../docker/cpu-penalty.mjs';

// Share one bounded stats query across tool queues using the same host sample.
// Never subtract child usage from the bot's own cgroup or count a reused name.
const observations = new WeakMap();
export async function admissionCpu(queue, load, { tool, work }) {
  const { usageRatio, cpuCount } = load;
  if (load.scope !== 'host' || !tool || work?.dockerIncomplete || !(cpuCount > 0) || !work?.items?.length || (process.env.DOCKER_HOST && !process.env.DOCKER_HOST.startsWith('unix://'))) return usageRatio;
  const ids = new Set(work.items.filter(item => item.source === 'docker' && item.tool !== tool && item.executionUuid && /^[a-f0-9]{64}$/.test(item.containerId)).map(item => item.containerId));
  if (!ids.size) return usageRatio;
  if (!observations.has(load)) {
    const sample = queue.sampleTaskCpu ?? sampleDockerContainersCpu;
    observations.set(
      load,
      Promise.resolve()
        .then(() => sample({ byId: true, timeoutMs: 4000 }))
        .catch(error => {
          if (queue.verbose) queue.log('Docker CPU unavailable (' + error.name + '), using host CPU');
          return null;
        })
    );
  }
  const measured = await observations.get(load);
  if (!measured || load.expiresAt <= Date.now()) return usageRatio;
  let reserved = 0;
  for (const id of ids) {
    const cores = measured.get(id);
    if (Number.isFinite(cores) && cores > 0 && cores <= cpuCount) reserved += cores;
  }
  const ratio = Math.max(0, usageRatio - reserved / cpuCount);
  if (queue.verbose) queue.log('CPU host ' + (usageRatio * 100).toFixed(1) + '%, other task cores ' + reserved.toFixed(2) + ', admission ' + (ratio * 100).toFixed(1) + '%');
  return ratio;
}
