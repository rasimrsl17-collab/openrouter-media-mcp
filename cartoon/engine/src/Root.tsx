import React from "react";
import { Composition } from "remotion";
import { CartoonShort } from "./short/Short";
import type { Plan } from "./short/story";
import sample from "./sample-plan.json";

// "Short": 30 fps. "Short15": the same plan rendered "on twos" (every 2nd frame, inputProps step 2), muxed back to 30 fps.
type Props = { plan: Plan; step?: number };
const meta = (step: number) => ({ props }: { props: Props }) => ({ durationInFrames: Math.max(1, Math.ceil(props.plan.total / step)), fps: 30 / step });
export const Root: React.FC = () => (
  <>
    <Composition id="Short" component={CartoonShort} durationInFrames={300} fps={30} width={1080} height={1920}
      defaultProps={{ plan: sample as unknown as Plan }} calculateMetadata={meta(1)} />
    <Composition id="Short15" component={CartoonShort} durationInFrames={150} fps={15} width={1080} height={1920}
      defaultProps={{ plan: sample as unknown as Plan }} calculateMetadata={meta(2)} />
  </>
);
