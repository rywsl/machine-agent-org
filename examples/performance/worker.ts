import { load } from "./bun_host";

let instance: ReturnType<typeof load> | undefined;
self.onmessage = ({ data }) => {
  if (data === null) {
    instance?.close();
    self.postMessage(null);
    return;
  }
  instance ??= load(data.pin);
  self.postMessage(instance.rustSad(data.a, data.b));
};
