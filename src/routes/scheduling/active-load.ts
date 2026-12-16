import { and, eq, isNull } from "drizzle-orm";
import { machineLoads, machineLoadUnits } from "@/db/schema/scheduling";

export async function unitHasActiveLoad(tx: any, unitId: number) {
  const [row] = await tx.select({ id: machineLoads.id }).from(machineLoadUnits).innerJoin(machineLoads, eq(machineLoadUnits.loadId, machineLoads.id)).where(and(eq(machineLoadUnits.unitId, unitId), isNull(machineLoadUnits.releasedAt), isNull(machineLoads.completedAt), isNull(machineLoads.canceledAt)));
  return !!row;
}
