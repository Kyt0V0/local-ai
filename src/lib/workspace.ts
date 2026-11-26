import { native } from "./bridge";
import { currentConfig, useStore } from "./store";

export async function ensureWorkspace(convId?: string): Promise<string> {
  const store = useStore.getState();
  if (!convId) {
    const existing = currentConfig(store).workspace;
    if (existing) return existing;
  }
  const id = convId ?? store.activeId ?? store.createConversation("New chat").id;
  const conv = useStore.getState().conversations[id];
  if (conv?.workspace) return conv.workspace;
  const folder = await native.workspaceFor(id);
  useStore.getState().patchConversation(id, { workspace: folder, workspaceManaged: true });
  return folder;
}
