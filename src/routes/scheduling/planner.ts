export type Machine = { id: number; name: string; programme: string; capacityGrams: number; available: boolean; busyUntil: number | null };
export type Work = { unitId: number; orderId: number; orderNumber: string; reworkTaskId: number | null; programme: string; weightGrams: number; durationMinutes: number; finishMinutes: number; dueAt: number; requestedAt: number };
export type PlannedLoad = { machineId: number; machineName: string; programme: string; startAt: number; endAt: number; totalGrams: number; units: Work[] };

// Greedy batcher: take the earliest-due unit, pick the first compatible
// machine available, then fill remaining capacity with compatible work.
export function planLoads(machines: Machine[], work: Work[], now: number, priority: "due" | "arrival" = "due") {
  const resources = machines.filter(m => m.available).map(m => ({ ...m, next: Math.max(now, m.busyUntil ?? now) }));
  const pending = [...work].sort((a, b) => (priority === "due" ? a.dueAt - b.dueAt : a.requestedAt - b.requestedAt) || a.requestedAt - b.requestedAt || a.unitId - b.unitId);
  const loads: PlannedLoad[] = [];
  const unscheduled: { unitId: number; orderId: number; reason: string }[] = [];
  while (pending.length) {
    const first = pending.shift()!;
    const suitable = resources.filter(m => m.programme === first.programme && m.capacityGrams >= first.weightGrams).sort((a, b) => a.next - b.next || a.id - b.id);
    if (!suitable.length) {
      unscheduled.push({ unitId: first.unitId, orderId: first.orderId, reason: "No available machine supports this programme and weight." });
      continue;
    }
    const machine = suitable[0];
    const members = [first];
    let grams = first.weightGrams;
    for (let i = 0; i < pending.length;) {
      const candidate = pending[i];
      if (members.length < 200 && candidate.programme === first.programme && candidate.durationMinutes === first.durationMinutes && grams + candidate.weightGrams <= machine.capacityGrams) {
        members.push(candidate); grams += candidate.weightGrams; pending.splice(i, 1);
      } else i++;
    }
    const startAt = machine.next;
    const endAt = startAt + first.durationMinutes * 60_000;
    machine.next = endAt;
    loads.push({ machineId: machine.id, machineName: machine.name, programme: first.programme, startAt, endAt, totalGrams: grams, units: members });
  }
  return { loads, unscheduled };
}
