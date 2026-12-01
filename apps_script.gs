/**
 * Google Apps Script Webhook (2-Way Sync): Team TaskFlow & Smart Sheet UI <-> Google Sheet Process Bar
 * Sheet: https://docs.google.com/spreadsheets/d/18RAsnMjtDT4wrRRQP-RqOGljbC26C8ratxDCmPyygl8/edit
 */

var DONE_BG = "#b6d7a8"; // สีเขียวอ่อนสำหรับขั้นตอนที่เสร็จแล้ว

function getTargetSheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheetByName("ชีต1") || ss.getSheetByName("VDO Process bar") || ss.getActiveSheet();
}

function isGreenColor(hex) {
  if (!hex) return false;
  var h = hex.toString().trim().toLowerCase();
  if (h === "#ffffff" || h === "white" || h === "" || h === "#000000") return false;
  if (h.charAt(0) === "#" && h.length === 7) {
    var r = parseInt(h.substr(1, 2), 16);
    var g = parseInt(h.substr(3, 2), 16);
    var b = parseInt(h.substr(5, 2), 16);
    if (!isNaN(r) && !isNaN(g) && !isNaN(b)) {
      return g > r + 12 && g > b + 8;
    }
  }
  return false;
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) ? e.parameter.action : "status";
    if (action === "read_sheet") {
      return jsonOut(readEntireSheet());
    }
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = getTargetSheet();
    return jsonOut({
      success: true,
      status: "active",
      name: "Taskflow Google Sheets Process Bar 2-Way Webhook",
      sheetTitle: ss.getName(),
      activeSheet: sheet.getName(),
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return jsonOut({ success: false, error: err.toString() });
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (ex) {
    return jsonOut({ success: false, error: "Server busy, please retry" });
  }

  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = getTargetSheet();
    var contents = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    var payload = JSON.parse(contents);
    var action = payload.action || "upsert";

    if (action === "ping" || action === "test") {
      return jsonOut({
        success: true,
        message: "Webhook connected successfully to Google Sheet Process Bar!",
        sheetTitle: ss.getName(),
        activeSheet: sheet.getName(),
        timestamp: new Date().toISOString()
      });
    }

    // 1. Read full sheet (values + cell backgrounds) for Smart Sheet UI (/sheet)
    if (action === "read_sheet") {
      return jsonOut(readEntireSheet());
    }

    // 2. Update a single cell (value + green done highlight) from Smart Sheet UI (/sheet)
    if (action === "update_cell") {
      var rIdx = parseInt(payload.rowIndex, 10);
      var cIdx = parseInt(payload.colIndex, 10);
      if (isNaN(rIdx) || rIdx < 2 || isNaN(cIdx) || cIdx < 1 || cIdx > 26) {
        return jsonOut({ success: false, error: "Invalid rowIndex or colIndex" });
      }
      var cellRange = sheet.getRange(rIdx, cIdx);
      if (payload.value !== undefined) {
        cellRange.setValue(payload.value === null ? "" : String(payload.value));
      }
      if (payload.done === true) {
        cellRange.setBackground(DONE_BG);
      } else if (payload.done === false) {
        cellRange.setBackground(null);
      }
      return jsonOut({
        success: true,
        rowIndex: rIdx,
        colIndex: cIdx,
        value: cellRange.getDisplayValue(),
        done: payload.done === true
      });
    }

    // 3. Add a new project row from Smart Sheet UI (/sheet)
    if (action === "add_row") {
      var prod = (payload.product || "").toString().trim();
      if (!prod) return jsonOut({ success: false, error: "Product name is required" });
      var newRowIdx = Math.max(sheet.getLastRow() + 1, 2);
      sheet.getRange(newRowIdx, 1).setValue(prod);
      if (payload.sow) sheet.getRange(newRowIdx, 2).setValue(String(payload.sow));
      if (payload.postDate) sheet.getRange(newRowIdx, 3).setValue(formatThaiSheetDate(payload.postDate));
      if (payload.postTime) sheet.getRange(newRowIdx, 4).setValue(formatSheetTime(payload.postTime));
      if (payload.postDate) sheet.getRange(newRowIdx, 19).setValue(formatThaiSheetDate(payload.postDate));
      return jsonOut({ success: true, rowIndex: newRowIdx, product: prod });
    }

    // 4. Update row metadata (Product, SOW, Post Date, Post Time)
    if (action === "update_row_meta") {
      var editRow = parseInt(payload.rowIndex, 10);
      if (isNaN(editRow) || editRow < 2) {
        return jsonOut({ success: false, error: "Invalid rowIndex" });
      }
      if (payload.product !== undefined) sheet.getRange(editRow, 1).setValue(String(payload.product).trim());
      if (payload.sow !== undefined) sheet.getRange(editRow, 2).setValue(String(payload.sow).trim());
      if (payload.postDate !== undefined) sheet.getRange(editRow, 3).setValue(formatThaiSheetDate(payload.postDate));
      if (payload.postTime !== undefined) sheet.getRange(editRow, 4).setValue(formatSheetTime(payload.postTime));
      return jsonOut({ success: true, rowIndex: editRow, updated: true });
    }

    // 5. Delete row
    if (action === "delete_row") {
      var delRow = parseInt(payload.rowIndex, 10);
      if (isNaN(delRow) || delRow < 2 || delRow > sheet.getLastRow()) {
        return jsonOut({ success: false, error: "Invalid rowIndex to delete" });
      }
      sheet.deleteRow(delRow);
      return jsonOut({ success: true, deletedRow: delRow });
    }

    // 6. Batch Upsert from Team TaskFlow main app
    if (action === "batch_upsert") {
      var tasks = payload.tasks || [];
      var results = [];
      var lastRow = sheet.getLastRow();
      var data = lastRow > 0 ? sheet.getRange(1, 1, lastRow, 22).getValues() : [];

      for (var i = 0; i < tasks.length; i++) {
        var r = upsertSingleTask(sheet, data, tasks[i]);
        results.push(r);
      }
      return jsonOut({ success: true, count: results.length, results: results });
    }

    // 7. Single Upsert from Team TaskFlow main app
    if (action === "upsert") {
      var lastRow2 = sheet.getLastRow();
      var data2 = lastRow2 > 0 ? sheet.getRange(1, 1, lastRow2, 22).getValues() : [];
      var res = upsertSingleTask(sheet, data2, payload.task || payload);
      return jsonOut({ success: true, result: res });
    }

    return jsonOut({ success: false, error: "Unknown action: " + action });
  } catch (err) {
    return jsonOut({ success: false, error: err.toString() });
  } finally {
    lock.releaseLock();
  }
}

function readEntireSheet() {
  var sheet = getTargetSheet();
  var lastRow = sheet.getLastRow();
  var numCols = 19;
  if (lastRow < 1) {
    return { success: true, headers: [], rows: [] };
  }
  var range = sheet.getRange(1, 1, lastRow, numCols);
  var displayVals = range.getDisplayValues();
  var bgs = range.getBackgrounds();
  var headers = displayVals[0] || [];
  var rows = [];

  for (var r = 1; r < displayVals.length; r++) {
    var rowVals = displayVals[r];
    var rowBgs = bgs[r];
    var prod = (rowVals[0] || "").toString().trim();
    var hasAny = prod !== "";
    if (!hasAny) {
      for (var k = 1; k < numCols; k++) {
        if ((rowVals[k] || "").toString().trim() !== "") {
          hasAny = true;
          break;
        }
      }
    }
    if (!hasAny) continue;

    var cells = {};
    for (var c = 4; c < numCols; c++) {
      var bgHex = (rowBgs[c] || "").toString().trim();
      cells[c + 1] = {
        value: (rowVals[c] || "").toString().trim(),
        done: isGreenColor(bgHex),
        bg: bgHex
      };
    }

    rows.push({
      rowIndex: r + 1,
      product: prod,
      sow: (rowVals[1] || "").toString().trim(),
      postDate: (rowVals[2] || "").toString().trim(),
      postTime: (rowVals[3] || "").toString().trim(),
      cells: cells
    });
  }

  return {
    success: true,
    sheetName: sheet.getName(),
    headers: headers,
    rows: rows,
    timestamp: new Date().toISOString()
  };
}

function formatThaiSheetDate(dStr) {
  if (!dStr) return "";
  dStr = dStr.toString().trim();
  if (dStr.indexOf(" - ") !== -1) {
    var parts = dStr.split(" - ");
    if (parts[0] === parts[1]) {
      return formatThaiSheetDate(parts[0]);
    }
    var p0 = parts[0].split("-");
    var p1 = parts[1].split("-");
    var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    if (p0.length === 3 && p1.length === 3) {
      var d0 = parseInt(p0[2], 10);
      var m0 = parseInt(p0[1], 10);
      var y0 = parseInt(p0[0], 10);
      var d1 = parseInt(p1[2], 10);
      var m1 = parseInt(p1[1], 10);
      var y1 = parseInt(p1[0], 10);
      if (m0 === m1 && y0 === y1 && m0 >= 1 && m0 <= 12) {
        return d0 + "-" + d1 + " " + months[m0 - 1];
      }
    }
    return formatThaiSheetDate(parts[0]) + " - " + formatThaiSheetDate(parts[1]);
  }
  if (dStr.indexOf("-") !== -1) {
    var p = dStr.split("-");
    if (p.length === 3 && p[0].length === 4) {
      var d = parseInt(p[2], 10);
      var m = parseInt(p[1], 10);
      var months2 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      if (m >= 1 && m <= 12) {
        return d + " " + months2[m - 1];
      }
    }
  }
  return dStr;
}

function formatSheetTime(tStr) {
  if (!tStr) return "";
  var s = tStr.toString().trim();
  if (s.toUpperCase().indexOf("AM") !== -1 || s.toUpperCase().indexOf("PM") !== -1) {
    return s;
  }
  var p = s.replace(".", ":").split(":");
  if (p.length >= 2) {
    var h = parseInt(p[0], 10);
    var m = p[1].substring(0, 2);
    if (!isNaN(h)) {
      var ampm = h >= 12 ? "PM" : "AM";
      var h12 = h % 12;
      if (h12 === 0) h12 = 12;
      return h12 + ":" + m + " " + ampm;
    }
  }
  return s;
}

function upsertSingleTask(sheet, data, task) {
  if (!task) return { error: "Empty task" };
  var targetRow = task.sheetRow;
  var productName = (task.title || "").trim();

  var cleanProd = productName
    .replace(/^(Shooting❗️ |ON❗️ |Shooting! |ON! |Shooting |ON )/i, "")
    .replace(/ \((Script|Roll A|ins|Edit|ตัดต่อ|เขียนบทสคริปต์|ปกคลิป|ปล่อยงาน|Photo Album|วันถ่ายทำ).*\)$/i, "")
    .trim();

  // 1. Find existing row by Product Name in Column A
  if (!targetRow || targetRow < 2) {
    var cLower = (cleanProd || productName).toLowerCase();
    for (var i = 1; i < data.length; i++) {
      var rowName = (data[i][0] || "").toString().trim().toLowerCase();
      if (!rowName) continue;
      if (rowName === cLower || rowName === productName.toLowerCase()) {
        targetRow = i + 1;
        break;
      }
    }
    if (!targetRow && cLower.length >= 3) {
      for (var j = 1; j < data.length; j++) {
        var rowName2 = (data[j][0] || "").toString().trim().toLowerCase();
        if (!rowName2) continue;
        if (rowName2.indexOf(cLower) !== -1 || cLower.indexOf(rowName2) !== -1) {
          targetRow = j + 1;
          break;
        }
      }
    }
  }

  // 2. Do not create duplicate row when editing from calendar
  if (!targetRow) {
    if (task.isNew === true) {
      targetRow = Math.max(sheet.getLastRow() + 1, 2);
    } else {
      return { skipped: true, error: "Row not found in sheet for: " + productName, product: productName };
    }
  }

  // 3. Dynamic column header mapping (first match wins, prevents Final Storyline / Script Review overwrite)
  var colMap = {
    product: 1, sow: 2, postDate: 3, postTime: 4,
    storyline: 10, rollA: 13, rollB: 14,
    edit: 16, draft: 17, cover: 18, finish: 19
  };
  var foundCols = {};
  if (data.length > 0 && Array.isArray(data[0])) {
    var headers = data[0];
    for (var c = 0; c < headers.length; c++) {
      var h = (headers[c] || "").toString().trim().toLowerCase();
      if (!h) continue;
      if (!foundCols.product && (h.indexOf("product") !== -1 || h.indexOf("ชื่อโปรเจกต์") !== -1 || h.indexOf("ชื่องาน") !== -1)) { colMap.product = c + 1; foundCols.product = true; }
      else if (!foundCols.sow && (h.indexOf("sow") !== -1 || h.indexOf("type") !== -1)) { colMap.sow = c + 1; foundCols.sow = true; }
      else if (!foundCols.postDate && (h.indexOf("post date") !== -1 || h.indexOf("วันโพสต์") !== -1 || h.indexOf("วันปล่อย") !== -1)) { colMap.postDate = c + 1; foundCols.postDate = true; }
      else if (!foundCols.postTime && (h.indexOf("post time") !== -1 || h.indexOf("เวลา") !== -1)) { colMap.postTime = c + 1; foundCols.postTime = true; }
      else if (!foundCols.storyline && (h.indexOf("storyline ส่ง") !== -1 || (h.indexOf("storyline") !== -1 && h.indexOf("final") === -1) || (h.indexOf("script") !== -1 && h.indexOf("review") === -1) || h.indexOf("สคริปต์") !== -1)) { colMap.storyline = c + 1; foundCols.storyline = true; }
      else if (!foundCols.rollA && (h.indexOf("roll a") !== -1 || h.indexOf("shooting") !== -1 || h.indexOf("ถ่ายทำ") !== -1)) { colMap.rollA = c + 1; foundCols.rollA = true; }
      else if (!foundCols.rollB && (h.indexOf("roll b") !== -1 || h.indexOf("ins") !== -1 || h.indexOf("ภาพแทรก") !== -1)) { colMap.rollB = c + 1; foundCols.rollB = true; }
      else if (!foundCols.edit && (h.indexOf("ตัดต่อ") !== -1 || (h.indexOf("edit") !== -1 && h.indexOf("draft") === -1))) { colMap.edit = c + 1; foundCols.edit = true; }
      else if (!foundCols.draft && (h.indexOf("draft") !== -1 || h.indexOf("caption") !== -1)) { colMap.draft = c + 1; foundCols.draft = true; }
      else if (!foundCols.cover && (h.indexOf("ปก") !== -1 || h.indexOf("cover") !== -1 || h.indexOf("thumbnail") !== -1)) { colMap.cover = c + 1; foundCols.cover = true; }
      else if (!foundCols.finish && (h.indexOf("finish") !== -1 || h.indexOf("all process") !== -1)) { colMap.finish = c + 1; foundCols.finish = true; }
    }
  }

  // 4. Update values & highlight completed cells in green
  var isDone = (task.status === "done");
  var isReset = (task.status === "todo" || task.status === "in-progress");
  var coloredCols = [];

  function setStageCellColor(colIdx) {
    if (!colIdx || targetRow < 2) return;
    try {
      if (isDone) {
        sheet.getRange(targetRow, colIdx).setBackground(DONE_BG);
        coloredCols.push(colIdx);
      } else if (isReset) {
        sheet.getRange(targetRow, colIdx).setBackground(null);
      }
    } catch (err) {}
  }

  if (task.isNew === true && (cleanProd || productName)) {
    sheet.getRange(targetRow, colMap.product).setValue(cleanProd || productName);
  }
  if (task.sow) sheet.getRange(targetRow, colMap.sow).setValue(task.sow);
  if (task.postDate) sheet.getRange(targetRow, colMap.postDate).setValue(formatThaiSheetDate(task.postDate));
  var postTimeVal = task.postTime || task.startTime;
  if (postTimeVal) sheet.getRange(targetRow, colMap.postTime).setValue(formatSheetTime(postTimeVal));

  if (task.storylineDate) sheet.getRange(targetRow, colMap.storyline).setValue(formatThaiSheetDate(task.storylineDate));
  if (task.stage === "storyline" || task.storylineDate) setStageCellColor(colMap.storyline);

  if (task.rollA) sheet.getRange(targetRow, colMap.rollA).setValue(formatThaiSheetDate(task.rollA));
  if (task.stage === "rollA" || task.rollA) setStageCellColor(colMap.rollA);

  if (task.rollB) sheet.getRange(targetRow, colMap.rollB).setValue(formatThaiSheetDate(task.rollB));
  if (task.stage === "rollB" || task.rollB) setStageCellColor(colMap.rollB);

  if (task.editDate) sheet.getRange(targetRow, colMap.edit).setValue(formatThaiSheetDate(task.editDate));
  if (task.draftDate) sheet.getRange(targetRow, colMap.draft).setValue(formatThaiSheetDate(task.draftDate));
  if (task.stage === "edit" || task.editDate || task.draftDate) {
    setStageCellColor(colMap.edit);
    setStageCellColor(colMap.draft);
  }

  if (task.coverDate) sheet.getRange(targetRow, colMap.cover).setValue(formatThaiSheetDate(task.coverDate));
  if (task.stage === "cover" || task.coverDate) setStageCellColor(colMap.cover);

  if (task.finishDate) sheet.getRange(targetRow, colMap.finish).setValue(formatThaiSheetDate(task.finishDate));
  if (task.stage === "finish" || task.finishDate) {
    setStageCellColor(colMap.finish);
    setStageCellColor(colMap.postDate);
  }

  return { rowIndex: targetRow, product: productName, updated: true, coloredCols: coloredCols };
}
