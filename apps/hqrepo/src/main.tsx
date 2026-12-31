import { createRoot } from "react-dom/client";
import HqRepo from "./page/hq-repo.tsx";
import "./page/base.css";
import "./page/hq.css";

createRoot(document.getElementById("root")!).render(<HqRepo />);
