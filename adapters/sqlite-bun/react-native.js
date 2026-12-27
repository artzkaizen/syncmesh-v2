/** What a phone's bundler finds here: this adapter opens a runtime's own SQLite, and a phone has another. */
export const defaultStore = () => {
  throw new Error("this SQLite adapter is not for a phone: make the client with syncmesh/expo");
};
