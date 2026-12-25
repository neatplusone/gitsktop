import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
  info: ErrorInfo | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, info: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[ErrorBoundary]", error, info);
    this.setState({ error, info });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        style={{
          padding: 24,
          fontFamily: "system-ui, sans-serif",
          color: "#fff",
          background: "#a32d2d",
          minHeight: "100vh",
          overflow: "auto",
        }}
      >
        <h1 style={{ marginTop: 0 }}>Render error</h1>
        <p style={{ fontSize: 14 }}>
          <strong>{this.state.error.name}:</strong> {this.state.error.message}
        </p>
        <pre
          style={{
            background: "rgba(0,0,0,0.3)",
            padding: 12,
            borderRadius: 6,
            fontSize: 12,
            whiteSpace: "pre-wrap",
            overflow: "auto",
          }}
        >
          {this.state.error.stack}
        </pre>
        {this.state.info && (
          <pre
            style={{
              background: "rgba(0,0,0,0.3)",
              padding: 12,
              borderRadius: 6,
              fontSize: 12,
              whiteSpace: "pre-wrap",
              overflow: "auto",
              marginTop: 12,
            }}
          >
            {this.state.info.componentStack}
          </pre>
        )}
      </div>
    );
  }
}
