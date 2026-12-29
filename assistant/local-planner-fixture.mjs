// Exercise the owner opt-out via the real RPC in legacy local-planner and shared-project journeys.
export async function useLocalPlanner(board, context) {
  const [{version, policy}] = await board.policies(context);
  await board.savePolicy({expected:version, policy:{...policy, enabled:false}},context);
}
