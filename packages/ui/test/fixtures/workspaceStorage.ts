export const workspaceStorage = {
  cookies: [],
  origins: [{
    origin: "http://127.0.0.1:1420",
    localStorage: [{ name: "unimux.workspaces.v3", value: JSON.stringify({
      shell: { activeId: "unimux", sidebarVisible: true,
        workspaces: ["unimux", "Experiments", "Scratch"].map(name => ({ name, id: name.toLowerCase() })) },
      boards: {},
    }) }],
  }],
};
