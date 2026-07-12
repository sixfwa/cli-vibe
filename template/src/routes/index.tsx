import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/")({
  component: Home,
});

function Home() {
  return (
    <main
      style={{
        fontFamily: "system-ui, sans-serif",
        display: "grid",
        placeItems: "center",
        minHeight: "100vh",
        margin: 0,
      }}
    >
      <div style={{ textAlign: "center" }}>
        <h1>✨ Fresh vibe app</h1>
        <p>Tell the agent what to build and watch this page change.</p>
      </div>
    </main>
  );
}
