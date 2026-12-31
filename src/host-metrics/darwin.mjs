// Read only system-wide numeric counters. Never return interface addresses.
export function swap(text) {
  const bytes = name => {
    const match = text.match(new RegExp(name + '\\s*=\\s*([0-9.]+)([KMGT]?)', 'i'));
    if (!match) throw new Error('Missing swap counter');
    return Math.round(Number(match[1]) * 1024 ** (' KMGT'.indexOf(match[2].toUpperCase()) || 0));
  };
  const totalBytes = bytes('total');
  const availableBytes = bytes('free');
  if (!Number.isSafeInteger(totalBytes) || !Number.isSafeInteger(availableBytes) || availableBytes > totalBytes) throw new Error('Invalid swap');
  return { totalBytes, availableBytes };
}

export function interfaces(raw) {
  const [header, ...lines] = raw.trim().split('\n');
  const columns = header.trim().split(/\s+/);
  const rows = [];
  for (const line of lines) {
    const cells = line.trim().split(/\s+/);
    if (!/^<Link#\d+>$/.test(cells[2]) || !/^[a-z][a-z0-9]{0,31}$/.test(cells[0]) || /^lo\d+$/.test(cells[0])) continue;
    // Some links omit the hardware address. Align numeric fields from the right.
    const counter = name => {
      const i = columns.indexOf(name);
      return i < 0 ? NaN : Number(cells[cells.length - columns.length + i]);
    };
    const values = { rxBytes: counter('Ibytes'), txBytes: counter('Obytes'), errors: counter('Ierrs') + counter('Oerrs'), drops: counter('Drop') };
    if (Object.values(values).every(value => Number.isSafeInteger(value) && value >= 0)) rows.push({ device: cells[0], ...values });
  }
  if (!rows.length || rows.length > 64) throw new Error('Interface counters unavailable');
  return rows;
}

export function transfers(raw) {
  const [disks, names, values] = raw
    .trim()
    .split('\n')
    .map(line => line.trim().split(/\s+/));
  if (!disks.length || disks.length > 64 || disks.length * 3 !== values?.length || names?.length !== values.length) throw new Error('Disk counters unavailable');
  return disks.map((device, index) => {
    const n = index * 3 + 2;
    const transferBytes = Math.round(Number(values[n]) * 1024 ** 2);
    if (!/^disk\d+$/.test(device) || names[n] !== 'MB' || !Number.isSafeInteger(transferBytes) || transferBytes < 0) throw new Error('Invalid disk counter');
    return { device, transferBytes };
  });
}

export function darwinCounters(io) {
  return {
    swap: async () => swap(await io.command('/usr/sbin/sysctl', '-n', 'vm.swapusage')),
    memoryPressureLevel: async () => {
      const value = Number(await io.command('/usr/sbin/sysctl', '-n', 'kern.memorystatus_vm_pressure_level'));
      if (![1, 2, 4].includes(value)) throw new Error('Memory pressure unavailable');
      return value;
    },
    network: async () => interfaces(await io.command('/usr/sbin/netstat', '-ibdn')),
    io: async () => transfers(await io.command('/usr/sbin/iostat', '-Id')),
  };
}
