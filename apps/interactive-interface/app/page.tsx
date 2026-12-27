import { redirect } from "next/navigation";

export default function HomePage() {
  const defaultInterfaceId = process.env.MAO_DEFAULT_INTERFACE_ID?.trim();
  if (defaultInterfaceId) redirect(`/interactive-interface/${encodeURIComponent(defaultInterfaceId)}`);
  return <main data-interface-entry="true" />;
}
