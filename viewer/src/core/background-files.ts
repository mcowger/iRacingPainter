/** The panorama of each background, embedded in compiled builds. CC0, from polyhaven.com. */
import garage from "../../backgrounds/autoshop_01.jpg" with { type: "file" };
import warehouse from "../../backgrounds/empty_warehouse_01.jpg" with { type: "file" };
import hangar from "../../backgrounds/small_hangar_01.jpg" with { type: "file" };

import straight from "../../backgrounds/zwartkops_straight_sunset.jpg" with { type: "file" };
import start from "../../backgrounds/zwartkops_start_morning.jpg" with { type: "file" };
import curveMorning from "../../backgrounds/zwartkops_curve_morning.jpg" with { type: "file" };
import curveSunset from "../../backgrounds/zwartkops_curve_sunset.jpg" with { type: "file" };
import pit from "../../backgrounds/zwartkops_pit.jpg" with { type: "file" };
import skidpan from "../../backgrounds/skidpan.jpg" with { type: "file" };

export const BACKGROUND_FILES: Record<string, string> = {
  garage,
  hangar,
  warehouse,
  "straight-sunset": straight,
  "start-morning": start,
  "curve-morning": curveMorning,
  "curve-sunset": curveSunset,
  pit,
  skidpan,
};
