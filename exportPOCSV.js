function exportPOCSV(poData) {
  if (!poData) {
    alert("No PO data found to export.");
    return;
  }

  const headers = [
    "PONum",
    "Fulfill",
    "VendorPartNum",
    "Qty",
    "Location",
    "Date",
    "ShippingTrackingNumber",
    "ShippingPackageCount",
    "ShippingCarrier",
    "ShippingCarrierService",
    "Tracking-Lot Number",
    "Tracking-Revision Level",
    "Tracking-Expiration Date",
    "Tracking-Serial Number"
  ];

  const csvRows = [headers.join(",")];

  // Clean PO Number (e.g., "PO4561" -> "4561")
  const cleanPONum = poData.poNumber ? poData.poNumber.replace(/\D/g, "") : (poData.id || "");
  const dateStr = poData.date
    ? new Date(poData.date).toLocaleDateString("en-US")
    : new Date().toLocaleDateString("en-US");

  const items = poData.items || [];

  items.forEach((item, itemIndex) => {
    const colorCode = item.colorCode || "DW";
    const skuCode = item.skuCode || item.sku || "";
    const vendorPartNum = skuCode ? `${colorCode}-${skuCode}` : colorCode;
    const qty = parseInt(item.quantity || item.qty, 10) || 0;
    const location = item.location || "";

    // 1. Item summary row
    const summaryRow = [
      cleanPONum,
      "TRUE",
      `"${vendorPartNum}"`,
      qty,
      `"${location}"`,
      dateStr,
      "", "", "", "", "", "", "", ""
    ];
    csvRows.push(summaryRow.join(","));

    // 2. Serial number detail rows
    for (let i = 1; i <= qty; i++) {
      const serialIndex = String((itemIndex + 1) * 1000 + i).padStart(11, "0");
      const serialNumber = `AABBCCDDEE${serialIndex}`;

      const serialRow = [
        serialNumber,
        "", "", "", "", "", "", "", "", "", "", "", "", ""
      ];
      csvRows.push(serialRow.join(","));
    }
  });

  // Trigger file download
  const blob = new Blob([csvRows.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);

  const link = document.createElement("a");
  link.href = url;
  link.setAttribute("download", `${poData.poNumber || "PO"}_export.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}