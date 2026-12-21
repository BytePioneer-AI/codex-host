// One tracker per turn. A planner may repeat its list as calls stream in.
// Without a native call ID, match the name at its position within the step.
export function toolNames() {
  const seen = new Set<string>();
  return (stepIndex: number, calls: unknown): string[] => {
    if (!Number.isSafeInteger(stepIndex) || !Array.isArray(calls)) return [];
    const names: string[] = [];
    for (const [index, call] of calls.entries()) {
      if (typeof call?.name !== "string" || !call.name.trim()) continue;
      const id = call.id ?? call.tool_call_id;
      const key =
        (typeof id === "string" && id) || Number.isSafeInteger(id)
          ? JSON.stringify([stepIndex, id])
          : JSON.stringify([stepIndex, index, call.name]);
      if (seen.has(key)) continue;
      seen.add(key);
      names.push(call.name);
    }
    return names;
  };
}
