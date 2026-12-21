import OBR, { Image, Item, Metadata, isImage } from "@owlbear-rodeo/sdk";
import { getPluginId } from "../getPluginId";
import {
  FULL_BAR_HEIGHT,
  createTrackerBubble,
  createTrackerDropdownLabel,
  getDropdownLabelDimensions,
  createTrackerBar,
  getBarItemIds,
  getBarTextId,
  getBubbleItemIds,
  createImageBubble,
  getImageBubbleItemIds,
  REDUCED_BAR_HEIGHT,
  MINIMAL_BAR_HEIGHT,
  createMinimalTrackerBar,
  getImageId,
  getImageBackgroundId,
} from "./compoundItemHelpers";
import {
  getTrackersFromItem,
  getTrackersHiddenFromItem,
} from "../trackerHelpersItem";
import {
  TRACKER_METADATA_ID,
  HIDDEN_METADATA_ID,
  MAX_TRACKER_COUNT,
} from "../trackerHelpersBasic";
import { BubblePosition } from "./trackerPositionHelper";
import { getImageCenter } from "./mathHelpers";
import { SettingsZod } from "../state/SettingsZod";
import { defaultSettings } from "../state/defaultTrackersState";

let itemsLast: Image[] = []; // for item change checks
const addItemsArray: Item[] = []; // for bulk addition or changing of items
const deleteItemsArray: string[] = []; // for bulk deletion of scene items
let sceneListenersSet = false;
let userRoleLast: "GM" | "PLAYER";

let verticalOffset = 0;
let trackersAboveToken = false;
let barHeightIsReduced = false;
let segmentsEnabled = true;
let decayPausedAll = false;
let segmentSettings = new Map<string, number>();

let decayTimerStarted = false;
const decayLastApplied = new Map<string, number>();
let extraRefreshIsDone = false;
const extraRefreshDelay = 1000;

export async function initOnMapTrackers() {
  // Handle when the scene is either changed or made ready after extension load
  OBR.scene.onReadyChange(async (isReady) => {
    if (isReady) {
      await getGlobalSettings();
      await refreshAllTrackers();
      await startTrackerUpdates();
      startAutomaticDecay();
      setTimeout(() => {
        if (!extraRefreshIsDone) refreshAllTrackers();
        extraRefreshIsDone = true;
      }, extraRefreshDelay);
    }
  });

  // Check if the scene is already ready once the extension loads
  const isReady = await OBR.scene.isReady();
  if (isReady) {
    await getGlobalSettings();
    await refreshAllTrackers();
    await startTrackerUpdates();
    startAutomaticDecay();
    setTimeout(() => {
      if (!extraRefreshIsDone) refreshAllTrackers();
      extraRefreshIsDone = true;
    }, extraRefreshDelay);
  }
}

/** returns true if global settings have changed */
async function getGlobalSettings(roomMetadata?: Metadata): Promise<boolean> {
  // load settings from room metadata if not passed to function
  if (typeof roomMetadata === "undefined") {
    roomMetadata = await OBR.room.getMetadata();
  }

  const settingsData = SettingsZod.partial().safeParse(
    roomMetadata[getPluginId("settings")],
  );
  const settings = { ...defaultSettings, ...settingsData.data };

  const settingsChange =
    settings.verticalOffset !== verticalOffset ||
    settings.trackersAboveToken !== trackersAboveToken ||
    settings.barHeightIsReduced !== barHeightIsReduced ||
    settings.segmentsEnabled !== segmentsEnabled ||
    (settings.decayPausedAll ?? false) !== decayPausedAll;

  verticalOffset = settings.verticalOffset;
  trackersAboveToken = settings.trackersAboveToken;
  barHeightIsReduced = settings.barHeightIsReduced;
  segmentsEnabled = settings.segmentsEnabled;
  decayPausedAll = settings.decayPausedAll ?? false;

  let segmentsChange = false;

  const newSegmentSettings = settings.segmentSettings;
  if (newSegmentSettings.length !== segmentSettings.size) segmentsChange = true;
  for (const setting of newSegmentSettings) {
    if (
      !segmentSettings.has(setting[0]) ||
      segmentSettings.get(setting[0]) !== setting[1]
    )
      segmentsChange = true;
  }
  segmentSettings = new Map(newSegmentSettings);

  const doRefresh = settingsChange || segmentsChange;

  return doRefresh;
}

async function refreshAllTrackers() {
  //get shapes from scene
  const items: Image[] = await OBR.scene.items.getItems(
    (item) =>
      (item.layer === "CHARACTER" || item.layer === "MOUNT") && isImage(item),
  );

  //store array of all items currently on the board for change monitoring
  itemsLast = items;

  //draw health bars
  const roll = await OBR.player.getRole();
  const sceneDpi = await OBR.scene.grid.getDpi();
  for (const item of items) {
    updateItemTrackers(item, roll, sceneDpi);
  }

  await OBR.scene.local.deleteItems(deleteItemsArray); //bulk delete items
  await batchAddToScene(addItemsArray);
  // await OBR.scene.local.addItems(addItemsArray); //bulk add items
  //clear add and delete arrays arrays
  addItemsArray.length = 0;
  deleteItemsArray.length = 0;
}

async function startTrackerUpdates() {
  if (!sceneListenersSet) {
    // Don't run this again unless the listeners have been unsubscribed
    sceneListenersSet = true;

    // Initialize previous user role
    userRoleLast = await OBR.player.getRole();

    // Handle role changes
    const unSubscribeFromPlayer = OBR.player.onChange((player) => {
      // Do a refresh if player role change is detected
      if (player.role !== userRoleLast) {
        refreshAllTrackers();
        userRoleLast = player.role;
      }
    });

    // Handle Global settings changes
    const unsubscribeFromSceneMetadata = OBR.room.onMetadataChange(
      async (metadata) => {
        const globalSettingsChanged = await getGlobalSettings(metadata);
        if (globalSettingsChanged) refreshAllTrackers();
      },
    );

    // Handle item changes (Update health bars)
    const unsubscribeFromItems = OBR.scene.items.onChange(
      async (itemsFromCallback) => {
        // Filter items for only images from character and mount layers
        const imagesFromCallback: Image[] = [];
        for (const item of itemsFromCallback) {
          if (
            (item.layer === "CHARACTER" || item.layer === "MOUNT") &&
            isImage(item)
          ) {
            imagesFromCallback.push(item);
          }
        }

        const changedItems = getChangedItems(imagesFromCallback);

        //update array of all items currently on the board
        itemsLast = imagesFromCallback;

        //draw health bars
        const role = await OBR.player.getRole();
        const sceneDpi = await OBR.scene.grid.getDpi();

        for (const item of changedItems) {
          updateItemTrackers(item, role, sceneDpi);
        }

        await OBR.scene.local.deleteItems(deleteItemsArray); //bulk delete items
        await OBR.scene.local.addItems(addItemsArray); //bulk add items

        //clear add and delete arrays arrays
        addItemsArray.length = 0;
        deleteItemsArray.length = 0;
      },
    );

    // Unsubscribe listeners that rely on the scene if it stops being ready
    const unsubscribeFromSceneReady = OBR.scene.onReadyChange((isReady) => {
      if (!isReady) {
        unSubscribeFromPlayer();
        unsubscribeFromSceneMetadata();
        unsubscribeFromItems();
        unsubscribeFromSceneReady();
        sceneListenersSet = false;
      }
    });
  }
}

function getChangedItems(items: Image[]): Image[] {
  const changedItems: Image[] = [];

  let s = 0; // # items skipped in itemsLast array, caused by deleted items

  for (let i = 0; i < items.length; i++) {
    //check for new items at the end of the list
    if (i > itemsLast.length - 1 - s) {
      changedItems.push(items[i]);
    } else if (itemsLast[i + s].id !== items[i].id) {
      s++; // Skip an index in itemsLast
      i--; // Reuse the index item in imagesFromCallback
      //check for scaling changes
    } else if (!(
      itemsLast[i + s].scale.x === items[i].scale.x &&
      itemsLast[i + s].scale.y === items[i].scale.y
    )) {
      // Bar text attachments must be deleted to prevent ghost selection highlight bug
      deleteItemsArray.push(
        ...Array(MAX_TRACKER_COUNT)
          .fill(undefined)
          .map((_, barIndex) => getBarTextId(items[i].id, barIndex)),
      );
      changedItems.push(items[i]);
    } else if (
      //check position, visibility, and metadata changes
      !(
        itemsLast[i + s].grid.offset.x === items[i].grid.offset.x &&
        itemsLast[i + s].grid.offset.y === items[i].grid.offset.y &&
        itemsLast[i + s].grid.dpi === items[i].grid.dpi &&
        itemsLast[i + s].visible === items[i].visible &&
        JSON.stringify(
          itemsLast[i + s].metadata[getPluginId(TRACKER_METADATA_ID)],
        ) ===
          JSON.stringify(items[i].metadata[getPluginId(TRACKER_METADATA_ID)]) &&
        JSON.stringify(
          itemsLast[i + s].metadata[getPluginId(HIDDEN_METADATA_ID)],
        ) === JSON.stringify(items[i].metadata[getPluginId(HIDDEN_METADATA_ID)])
      )
    ) {
      //update items
      changedItems.push(items[i]);
    }
  }

  return changedItems;
}

function updateItemTrackers(
  item: Image,
  role: "PLAYER" | "GM",
  sceneDpi: number,
) {
  // Extract metadata from the token
  const trackers = getTrackersFromItem(item);
  const trackersHidden = getTrackersHiddenFromItem(item);

  if (
    (role === "GM" && trackers.length === 0 && !trackersHidden) ||
    (role === "PLAYER" && trackers.length === 0) ||
    (role === "PLAYER" && trackersHidden && !segmentsEnabled)
  ) {
    // Display nothing, delete any existing tracker attachments
    addAllItemAttachmentsToDeleteList(item.id);
  } else if (role === "PLAYER" && trackersHidden) {
    // Display limited trackers depending on GM configuration
    console.log("Experimental limited view being displayed");
    createPlayerVisibleTrackers();
  } else {
    // Display full trackers
    createAllTrackers();
  }

  function createPlayerVisibleTrackers() {
    // Determine token bounds
    const unsafeBounds = getImageBounds(item, sceneDpi);
    unsafeBounds.width = Math.abs(unsafeBounds.width);
    unsafeBounds.height = Math.abs(unsafeBounds.height);
    const bounds = {
      width: Math.max(unsafeBounds.width, sceneDpi),
      height: Math.max(unsafeBounds.height, sceneDpi),
    };

    // Determine coordinate origin for drawing stats
    const origin = getImageCenter(item, sceneDpi);
    if (trackersAboveToken) origin.y -= bounds.height;

    const barHeight = MINIMAL_BAR_HEIGHT;

    // Add bar trackers
    const segmentSettingsNames = [...segmentSettings.keys()];
    const barTrackers = trackers.filter(
      (tracker) =>
        tracker.name !== undefined &&
        segmentSettingsNames.includes(tracker.name) &&
        tracker.showOnMap !== false &&
        tracker.variant === "value-max",
    );

    let accumulatedBarHeight = 0;
    barTrackers.forEach((tracker, index) => {
      const trackerBarHeight = tracker.barHeight ?? barHeight;
      if (tracker.name !== undefined && segmentSettings.has(tracker.name)) {
        addItemsArray.push(
          ...createMinimalTrackerBar(
            item,
            bounds,
            tracker,
            {
              x: origin.x,
              y:
                origin.y -
                accumulatedBarHeight +
                bounds.height / 2 -
                verticalOffset,
            },
            segmentSettings.get(tracker.name),
            index,
          ),
        );
      }
      accumulatedBarHeight += trackerBarHeight;
    });

    // Clean up extra bars
    for (let i = barTrackers.length; i < MAX_TRACKER_COUNT; i++) {
      deleteItemsArray.push(...getBarItemIds(item.id, i));
    }

    // Delete all bar text attachments
    for (let i = 0; i < MAX_TRACKER_COUNT; i++) {
      deleteItemsArray.push(getBarTextId(item.id, i));
    }

    // Delete all bubbles
    addAllBubbleTrackersToDeleteList(item.id);

    // Delete Hide bubble
    addHideBubbleToDeleteList(item.id);
  }

  function createAllTrackers() {
    // Determine token bounds
    const unsafeBounds = getImageBounds(item, sceneDpi);
    unsafeBounds.width = Math.abs(unsafeBounds.width);
    unsafeBounds.height = Math.abs(unsafeBounds.height);
    const bounds = {
      width: Math.max(unsafeBounds.width, sceneDpi),
      height: Math.max(unsafeBounds.height, sceneDpi),
    };

    // Determine coordinate origin for drawing stats
    const origin = getImageCenter(item, sceneDpi);
    if (trackersAboveToken) origin.y -= bounds.height;

    const barHeight = barHeightIsReduced ? REDUCED_BAR_HEIGHT : FULL_BAR_HEIGHT;

    // Add bar trackers
    const barTrackers = trackers.filter(
      (tracker) => tracker.variant === "value-max",
    );

    let accumulatedBarHeight = 0;
    barTrackers.forEach((tracker, index) => {
      const trackerBarHeight = tracker.barHeight ?? barHeight;
      if (tracker.showOnMap === false) {
        // console.log("hidden", barIndex);
        deleteItemsArray.push(...getBarItemIds(item.id, index));
      } else {
        addItemsArray.push(
          ...createTrackerBar(
            item,
            bounds,
            tracker,
            {
              x: origin.x,
              y:
                origin.y -
                accumulatedBarHeight +
                bounds.height / 2 -
                verticalOffset,
            },
            index,
            barHeightIsReduced,
          ),
        );
      }
      accumulatedBarHeight += trackerBarHeight;
    });

    // Clean up extra bars
    for (let i = barTrackers.length; i < MAX_TRACKER_COUNT; i++) {
      deleteItemsArray.push(...getBarItemIds(item.id, i));
    }

    const bubblePosition = new BubblePosition(
      origin,
      bounds,
      barTrackers.length,
      barHeight,
      trackersAboveToken,
      accumulatedBarHeight,
    );

    // Add hidden indicator
    const hideLabelName = "hide";
    if (!trackersHidden) {
      deleteItemsArray.push(...getImageBubbleItemIds(item.id, hideLabelName));
    } else {
      const position = bubblePosition.getNew();
      const hideIndicator = createImageBubble(
        item,
        sceneDpi,
        { x: position.x, y: position.y - verticalOffset },
        "black",
        "https://raw.githubusercontent.com/SeamusFinlayson/owl-trackers/main/src/assets/visibility_off.png",
        getImageId(item.id, hideLabelName),
        getImageBackgroundId(item.id, hideLabelName),
      );
      addItemsArray.push(...hideIndicator);
    }

    // Add bubble trackers
    const bubbleTrackers = trackers.filter(
      (tracker) =>
        tracker.variant === "value" ||
        tracker.variant === "counter" ||
        tracker.variant === "checkbox" ||
        tracker.variant === "dropdown",
    );

    bubbleTrackers.forEach((tracker, index) => {
      if (tracker.showOnMap === false) {
        deleteItemsArray.push(...getBubbleItemIds(item.id, index));
      } else if (tracker.variant === "dropdown") {
        const dimensions = getDropdownLabelDimensions(tracker, bounds.width);
        const position = bubblePosition.getNew(
          dimensions.width,
          dimensions.height,
        );
        addItemsArray.push(
          ...createTrackerDropdownLabel(
            item,
            tracker,
            {
              x: position.x,
              y: position.y - verticalOffset,
            },
            index,
            bounds.width,
          ),
        );
      } else {
        const position = bubblePosition.getNew(
          tracker.bubbleSize ?? 30,
        );
        addItemsArray.push(
          ...createTrackerBubble(
            item,
            tracker,
            {
              x: position.x,
              y: position.y - verticalOffset,
            },
            index,
          ),
        );
      }
    });

    for (let i = bubbleTrackers.length; i < MAX_TRACKER_COUNT; i++) {
      deleteItemsArray.push(...getBubbleItemIds(item.id, i));
    }
  }
}

const getImageBounds = (item: Image, dpi: number) => {
  const dpiScale = dpi / item.grid.dpi;
  const width = item.image.width * dpiScale * item.scale.x;
  const height = item.image.height * dpiScale * item.scale.y;
  return { width, height };
};

function addAllItemAttachmentsToDeleteList(itemId: string) {
  for (let i = 0; i < MAX_TRACKER_COUNT; i++) {
    deleteItemsArray.push(...getBarItemIds(itemId, i));
  }
  addAllBubbleTrackersToDeleteList(itemId);
  addHideBubbleToDeleteList(itemId);
}

function addAllBubbleTrackersToDeleteList(itemId: string) {
  for (let i = 0; i < MAX_TRACKER_COUNT; i++) {
    deleteItemsArray.push(...getBubbleItemIds(itemId, i));
  }
}

function addHideBubbleToDeleteList(itemId: string) {
  deleteItemsArray.push(...getImageBubbleItemIds(itemId, "hide"));
}

// Prevent errors when many items are added at onces
const MAX_UPDATE_LENGTH = 100;
async function batchAddToScene(items: Item[]) {
  for (let i = 0; i < Math.ceil(items.length / MAX_UPDATE_LENGTH); i++) {
    await OBR.scene.local.addItems(
      items.slice(i * MAX_UPDATE_LENGTH, (i + 1) * MAX_UPDATE_LENGTH),
    );
  }
}


/** GM-side automatic stat decay. Tracker settings are stored on the token itself. */
function startAutomaticDecay() {
  if (decayTimerStarted) return;
  decayTimerStarted = true;
  setInterval(async () => {
    try {
      if (!(await OBR.scene.isReady()) || (await OBR.player.getRole()) !== "GM") return;
      const items = await OBR.scene.items.getItems(
        (item) => (item.layer === "CHARACTER" || item.layer === "MOUNT") && isImage(item),
      );
      const now = Date.now();
      for (const item of items) {
        const trackers = getTrackersFromItem(item);
        if (decayPausedAll) {
          // Reset timers while globally paused so resuming never causes catch-up decay.
          for (const tracker of trackers) {
            if (tracker.variant === "value-max" && tracker.decayEnabled) {
              decayLastApplied.set(`${item.id}:${tracker.id}`, now);
            }
          }
          continue;
        }
        let changed = false;
        for (const tracker of trackers) {
          if (tracker.variant !== "value-max") continue;
          const key = `${item.id}:${tracker.id}`;
          if (!tracker.decayEnabled || tracker.decayPaused) {
            decayLastApplied.set(key, now);
            continue;
          }
          const intervalMs = Math.max(1, tracker.decayIntervalSeconds ?? 60) * 1000;
          // Prefer the timestamp saved with the tracker so the countdown survives
          // scene changes and extension reloads. The in-memory map is only a cache.
          const storedLast = decayLastApplied.get(key) ?? tracker.decayLastAppliedAt;
          if (storedLast === undefined) {
            // Save the initial start time too, so a scene change/reload during the
            // first interval does not restart the countdown from zero.
            decayLastApplied.set(key, now);
            tracker.decayLastAppliedAt = now;
            changed = true;
            continue;
          }
          const last = storedLast;
          if (now - last < intervalMs) continue;
          const elapsedIntervals = Math.floor((now - last) / intervalMs);
          const amount = Math.max(0, tracker.decayAmount ?? 1) * elapsedIntervals;
          tracker.value = Math.max(0, tracker.value - amount);
          const nextLastApplied = last + elapsedIntervals * intervalMs;
          decayLastApplied.set(key, nextLastApplied);
          tracker.decayLastAppliedAt = nextLastApplied;
          changed = true;
        }
        if (changed) {
          await OBR.scene.items.updateItems([item.id], (currentItems) => {
            const current = currentItems[0];
            current.metadata[getPluginId(TRACKER_METADATA_ID)] = trackers;
          });
        }
      }
    } catch (error) {
      console.error("Automatic tracker decay failed:", error);
    }
  }, 1000);
}
