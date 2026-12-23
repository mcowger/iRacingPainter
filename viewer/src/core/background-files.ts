/** The panorama of each background, embedded in compiled builds. CC0, from polyhaven.com. */
import garage from "../../backgrounds/autoshop_01.jpg" with { type: "file" };
import warehouse from "../../backgrounds/empty_warehouse_01.jpg" with { type: "file" };
import hangar from "../../backgrounds/small_hangar_01.jpg" with { type: "file" };

export const BACKGROUND_FILES: Record<string, string> = { garage, hangar, warehouse };
