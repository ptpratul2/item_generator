// Copyright (c) 2024, Pratul Tiwari and contributors
// For license information, please see license.txt

// Review / Send to Ecode / Discard should not block on mandatory fields.
(function () {
	const SKIP_MANDATORY_ACTIONS = new Set([
		"reject", // backward compatibility
		"review",
		"review to ecode",
		"send to ecode",
		"discard"
	]);

	const should_skip_mandatory = (frm) => {
		const action = (frm.selected_workflow_action || "").trim().toLowerCase();
		return frm.doctype === "Item Code Request" && SKIP_MANDATORY_ACTIONS.has(action);
	};

	const original_check_mandatory = frappe.ui.form.check_mandatory;
	frappe.ui.form.check_mandatory = function (frm) {
		if (should_skip_mandatory(frm)) {
			return true;
		}
		return original_check_mandatory(frm);
	};
})();

frappe.ui.form.on('Item Code Request', {
	setup: function (frm) {
		frm.set_query('cost_center', function () {
			return {
				filters: {
					'company': frm.doc.company
				}
			};
		});

		frm.set_query('department', function () {
			return {
				filters: {
					'company': frm.doc.company
				}
			};
		});

		frm.set_query('expense_account', 'items', function () {
			return {
				filters: {
					'company': frm.doc.company,
					'is_group': 0
				}
			};
		});
	},

	refresh: function (frm) {
		// Show notification for Codification Users
		if (frappe.user.has_role('Codification User') &&
			frm.doc.workflow_state === 'Pending Codification' &&
			frm.doc.docstatus === 0) {

			// Check if all items have generated codes
			let items_without_code = frm.doc.items.filter(item => !item.generated_code).length;

			if (items_without_code > 0) {
				frm.dashboard.add_comment(
					__(`Please add Generated Codes for ${items_without_code} item(s).`),
					'blue',
					true
				);
			}
		}

		// Add custom buttons for Approved state
		if (frm.doc.workflow_state === 'Approved' && frm.doc.docstatus === 1) {
			// Add button to view created items
			if (frm.doc.items_created > 0) {
				frm.add_custom_button(__('View Created Items'), function () {
					let created_items = frm.doc.items.filter(item => item.item_created);
					if (created_items.length === 1) {
						frappe.set_route('Form', 'Item', created_items[0].generated_code);
					} else {
						// Show list of created items
						frappe.route_options = {
							"item_code": ["in", created_items.map(item => item.generated_code)]
						};
						frappe.set_route('List', 'Item');
					}
				});
			}

			// Add button to create remaining items
			let items_to_create = frm.doc.items.filter(
				item => item.generated_code && !item.item_created
			).length;

			if (items_to_create > 0) {
				frm.add_custom_button(__(`Create ${items_to_create} Item(s)`), function () {
					frappe.confirm(
						__(`Do you want to create ${items_to_create} item(s) in ERPNext?`),
						function () {
							frm.save('Update');
						}
					);
				});
			}
		}

		// Update summary on refresh
        update_summary(frm);
        set_latest_item_row(frm);
        attach_item_row_tracking(frm);
        add_description_mic(frm);
		
	},

	validate: function (frm) {
		// Update summary before save
		update_summary(frm);
	},

	before_workflow_action: function (frm) {
		const action = (frm.selected_workflow_action || '').trim().toLowerCase();
		if (
			action === 'review' ||
			action === 'review to ecode' ||
			action === 'send to ecode' ||
			action === 'discard'
		) {
			return;
		}
		if (
			frm.doc.workflow_state === 'Pending Codification' &&
			frm.selected_workflow_action === 'Add Code'
		) {
			let items_without_code = frm.doc.items.filter((item) => !item.generated_code).length;
			if (items_without_code > 0) {
				frappe.throw(
					__('Please add Generated Codes for {0} item(s).', [items_without_code])
				);
			}
			let asset_items_without_code = frm.doc.items.filter(
				(item) => item.is_asset_item && !(item.asset_code || '').trim()
			).length;
			if (asset_items_without_code > 0) {
				frappe.throw(
					__('Please add Asset Codes for {0} asset item(s).', [asset_items_without_code])
				);
			}
		}
	},

	cost_center: function (frm) {
		if (frm.doc.cost_center) {
			frappe.db.get_value('Cost Center', frm.doc.cost_center, 'company')
				.then(r => {
					if (r && r.message && r.message.company) {
						frm.set_value('company', r.message.company);
					}
				});
		}
	}
});

// Child table events
frappe.ui.form.on('Item Code Request Item', {
	items_add: function (frm, cdt, cdn) {
        frm._ai_active_item_row = { cdt, cdn };
		update_summary(frm);
	},

	items_remove: function (frm, cdt, cdn) {
        // If active row was removed, fallback to the last remaining row
        if (frm._ai_active_item_row?.cdn === cdn) {
            const remaining = frm.doc.items || [];
            const lastRow = remaining[remaining.length - 1];

            frm._ai_active_item_row = lastRow
                ? { cdt: lastRow.doctype, cdn: lastRow.name }
                : null;
        }

		update_summary(frm);
	},

	generated_code: function (frm, cdt, cdn) {
		update_summary(frm);
	},

	is_asset_item: function (frm, cdt, cdn) {
		let row = locals[cdt][cdn];
		if (row.is_asset_item) {
			// ERPNext: fixed asset items must be non-stock
			frappe.model.set_value(cdt, cdn, 'is_stock_item', 0);
		}
		if (!row.is_asset_item) {
			frappe.model.set_value(cdt, cdn, 'asset_category', '');
		}
		frm.refresh_field('items');
	},

	item_name: function (frm, cdt, cdn) {
		// Auto-refresh the grid
		frm.refresh_field('items');
	},
});

// Helper function to update summary
function update_summary(frm) {
	if (!frm.doc.items) {
		frm.set_value('total_items', 0);
		frm.set_value('items_with_code', 0);
		frm.set_value('items_created', 0);
		return;
	}

	let total_items = frm.doc.items.length;
	let items_with_code = frm.doc.items.filter(item => item.generated_code).length;
	let items_created = frm.doc.items.filter(item => item.item_created).length;

	frm.set_value('total_items', total_items);
	frm.set_value('items_with_code', items_with_code);
	frm.set_value('items_created', items_created);
}

// Custom field rendering for generated_code in child table
frappe.ui.form.on('Item Code Request Item', {
	form_render: function (frm, cdt, cdn) {
		const grid = frm.fields_dict.items?.grid;
        const gridRow = grid?.grid_rows_by_docname?.[cdn]
		// Make generated_code editable only for Codification Users in Pending Codification state
		if (frappe.user.has_role('Codification User') &&
			frm.doc.workflow_state === 'Pending Codification' &&
			frm.doc.docstatus === 0) {
			// Field is editable
			if (gridRow) {
				gridRow.toggle_editable('generated_code', true);
			}
		} else {
			// Field is read-only
			if (gridRow) {
				gridRow.toggle_editable('generated_code', false);
			}
		}
		// add_description_mic(frm, cdt, cdn);
        // Track currently opened row
        frm._ai_active_item_row = {
            cdt: cdt,
            cdn: cdn
        };

        add_description_mic(frm, cdt, cdn);
	}
});


function add_description_mic(frm) {
    const itemsField = frm.fields_dict.items;
    if (!itemsField?.$wrapper) return;

    const section = itemsField.$wrapper.closest(".form-section");
    const sectionHead = section.find(".section-head").first();

    if (!section.length || !sectionHead.length) return;

    // ---------------------------------------------
    // Create / Reuse ONE toolbar and ONE AI button
    // ---------------------------------------------

    let toolbars = section.find(".item-ai-toolbar");
    let toolbar = toolbars.first();

    // Remove duplicates from this section
    toolbars.not(toolbar).remove();

    if (!toolbar.length) {
        toolbar = $(`
            <div class="item-ai-toolbar"
                style="display:inline-flex;align-items:center;margin:0;">
            </div>
        `);
    }

    // Keep toolbar beside the section title
    sectionHead.css({
        display: "flex",
        alignItems: "center",
        gap: "10px"
    });

    // Reattach existing toolbar if necessary
    if (!sectionHead.find(".item-ai-toolbar").length) {
        sectionHead.prepend(toolbar);
    }

    let mic = toolbar.find(".item-name-ai-mic-btn").first();

    // Remove duplicate buttons
    toolbar.find(".item-name-ai-mic-btn").not(mic).remove();

    // Create button only once
    if (!mic.length) {
        mic = $(`
            <button type="button"
                class="item-name-ai-mic-btn "
                title="Speak item details"
                aria-label="Speak item details">
                <span class="fa fa-microphone"></span>
                <span>Speak Item Details</span>
            </button>
        `);

        toolbar.append(mic);
    }

    // ---------------------------------------------
    // Button styling
    // ---------------------------------------------

    mic.css({
        margin: "0",
        whiteSpace: "nowrap"
    });

    // Rebind safely: never stack click handlers
    mic.off("click.ai_item_details");

    // ---------------------------------------------
    // Reset Button
    // ---------------------------------------------

    function resetMic() {
        mic.prop("disabled", false);

        mic.find("span:last").text("Speak Item Details");

        mic.find(".fa")
            .removeClass("fa-spinner fa-spin")
            .addClass("fa-microphone");
    }

    // ---------------------------------------------
    // Button Click
    // ---------------------------------------------

    mic.on("click.ai_item_details", function (e) {
        e.preventDefault();
        e.stopPropagation();

        set_latest_item_row(frm);

        const activeRow = frm._ai_active_item_row;

        let targetCdt = activeRow?.cdt;
        let targetCdn = activeRow?.cdn;

        let targetRow = targetCdt && targetCdn
        ? locals[targetCdt]?.[targetCdn]
        : null;

       // Fallback to latest row if active row is invalid
        if (!targetRow) {
            const items = frm.doc.items || [];
            const lastRow = items[items.length - 1];

            if (lastRow) {
                targetCdt = lastRow.doctype;
                targetCdn = lastRow.name;
                targetRow = locals[targetCdt]?.[targetCdn];

                frm._ai_active_item_row = {
                    cdt: targetCdt,
                    cdn: targetCdn
                };
            }
        }
    


        // No row available
        if (!targetRow) {
            frappe.msgprint({
                title: __("No Item Row"),
                indicator: "orange",
                message: __("Please add an item row first.")
            });
            return;
        }

        // Capture row for this AI session
        const sessionCdt = targetCdt;
        const sessionCdn = targetCdn;

        // ---------------------------------------------
        // Browser Speech Recognition
        // ---------------------------------------------

        const SpeechRecognition =
            window.SpeechRecognition ||
            window.webkitSpeechRecognition;

        if (!SpeechRecognition) {
            frappe.msgprint({
                title: __("Browser Not Supported"),
                indicator: "red",
                message: __(
                    "Voice input requires Google Chrome or Microsoft Edge."
                )
            });
            return;
        }

        const recognition = new SpeechRecognition();

        recognition.lang = "hi-IN";
        recognition.continuous = false;
        recognition.interimResults = false;
        recognition.maxAlternatives = 1;

        mic.prop("disabled", true);
        mic.find("span:last").text("Listening...");
        mic.find(".fa")
            .removeClass("fa-microphone")
            .addClass("fa-spinner fa-spin");

        // ---------------------------------------------
        // Speech Result
        // ---------------------------------------------

        recognition.onresult = async function (event) {
            const spokenText = (
                event.results?.[0]?.[0]?.transcript || ""
            ).trim();

            if (!spokenText) {
                frappe.msgprint(__("No speech detected. Please speak again."));
                return;
            }

            console.log("Recognized Speech:", spokenText);

            // Verify the captured target row still exists
            const currentRow = locals[sessionCdt]?.[sessionCdn];

            if (!currentRow) {
                frappe.msgprint({
                    title: __("Item Row Not Found"),
                    indicator: "orange",
                    message: __("The target item row no longer exists. Please open it again.")
                });
                return;
            }

            try {
                frappe.show_alert({
                    message: __("Speech received. Gemini AI is processing..."),
                    indicator: "blue"
                }, 5);

                // -----------------------------------------
                // Gemini API
                // -----------------------------------------

                const response = await frappe.call({
                    method: "item_generator.ai_description.generate_item_fields",
                    args: {
                        spoken_text: spokenText,
                        company: frm.doc.company || ""
                    },
                    freeze: true,
                    freeze_message: __(
                        "Gemini AI is researching the product and generating item details..."
                    )
                });

                const fields = response.message;
                const row = locals[sessionCdt]?.[sessionCdn];

                if (!fields || !row) {
                    frappe.msgprint(__("Gemini did not return item fields."));
                    return;
                }

                // -----------------------------------------
                // Fill child table fields
                // -----------------------------------------

                const linkFields = {
                    hsn_code: "hsn_matched",
                    item_group: "item_group_matched",
                    uom: "uom_matched"
                };

                const fieldsToFill = [
                    "item_name",
                    "hsn_code",
                    "description",
                    "item_group",
                    "uom",
                    "asset_category",
                    "expense_account"
                ];

                for (const fieldname of fieldsToFill) {
                    const value = fields[fieldname];

                    // Clear Link fields if not matched in ERP
                    if (
                        linkFields[fieldname] &&
                        fields[linkFields[fieldname]] === false
                    ) {
                        await frappe.model.set_value(
                            sessionCdt,
                            sessionCdn,
                            fieldname,
                            ""
                        );
                        continue;
                    }

                    // Fill returned values
                    if (value !== undefined && value !== null) {
                        await frappe.model.set_value(
                            sessionCdt,
                            sessionCdn,
                            fieldname,
                            value
                        );
                    }
                }

                // -----------------------------------------
                // Asset / Stock handling
                // Fixed asset items must be non-stock
                // -----------------------------------------

                if (typeof fields.is_asset_item === "boolean") {
                    await frappe.model.set_value(
                        sessionCdt,
                        sessionCdn,
                        "is_asset_item",
                        fields.is_asset_item ? 1 : 0
                    );
                }

                if (fields.is_asset_item === true) {
                    await frappe.model.set_value(
                        sessionCdt,
                        sessionCdn,
                        "is_stock_item",
                        0
                    );
                } else if (typeof fields.is_stock_item === "boolean") {
                    await frappe.model.set_value(
                        sessionCdt,
                        sessionCdn,
                        "is_stock_item",
                        fields.is_stock_item ? 1 : 0
                    );
                }

                // Refresh the child table
                frm.refresh_field("items");

                // -----------------------------------------
                // Link validation warnings
                // -----------------------------------------

                const missing = [];

                if (fields.hsn_matched === false) {
                    missing.push(
                        __("HSN Code was not found in the existing GST HSN Code list.")
                    );
                }

                if (fields.item_group_matched === false) {
                    missing.push(
                        __("Item Group did not match an existing Item Group.")
                    );
                }

                if (fields.uom_matched === false) {
                    missing.push(
                        __("UOM did not match an existing UOM.")
                    );
                }

                if (missing.length) {
                    frappe.msgprint({
                        title: __("Selection Needs Review"),
                        indicator: "orange",
                        message:
                            "<ul>" +
                            missing.map(message =>
                                `<li>${frappe.utils.escape_html(message)}</li>`
                            ).join("") +
                            "</ul>"
                    });
                }

                // -----------------------------------------
                // Google Search status
                // -----------------------------------------

                if (fields.search_performed) {
                    frappe.show_alert({
                        message: __(
                            "Gemini AI completed the research and filled the item details."
                        ),
                        indicator: "green"
                    }, 7);
                } else {
                    frappe.msgprint({
                        title: __("Description Verification Required"),
                        indicator: "orange",
                        message: __(
                            "No Google Search sources were returned. Please verify the generated description manually."
                        )
                    });
                }

                // -----------------------------------------
                // Google Search Sources
                // -----------------------------------------

                const sources = Array.isArray(fields.sources)
                    ? fields.sources
                    : [];

                if (sources.length) {
                    const sourceHtml = sources.map(source => {
                        const title = frappe.utils.escape_html(
                            source.title || source.url || __("Source")
                        );

                        const url = source.url || "";

                        // Only allow HTTP / HTTPS links
                        const safeUrl = /^https?:\/\//i.test(url)
                            ? frappe.utils.escape_html(url)
                            : "";

                        return safeUrl
                            ? `<li>
                                <a href="${safeUrl}"
                                   target="_blank"
                                   rel="noopener noreferrer">${title}</a>
                               </li>`
                            : `<li>${title}</li>`;
                    }).join("");

                    frappe.msgprint({
                        title: __("Google Search Sources"),
                        message:
                            `<p>${__("Review the sources used by Gemini:")}</p>` +
                            `<ul>${sourceHtml}</ul>`
                    });
                }

            } catch (error) {
                console.error("Gemini AI Item Generation Error:", error);

                const errorText = [
                    error?.message,
                    error?.exc,
                    error?._server_messages
                ].filter(Boolean).join(" ");

                const isQuotaError =
                    /429|quota|resource_exhausted|rate limit/i.test(errorText);

                const isAuthError =
                    /401|403|api key|authentication/i.test(errorText);

                frappe.msgprint({
                    title: __("Item Generation Failed"),
                    indicator: "red",
                    message: isQuotaError
                        ? __("Gemini API quota exceeded. Check API usage and billing.")
                        : isAuthError
                            ? __("Gemini API authentication failed. Check the API key and project permissions.")
                            : __("Could not generate item fields. Check ERPNext Error Log.")
                });
            }
        };

        // ---------------------------------------------
        // Speech Errors
        // ---------------------------------------------

        recognition.onerror = function (event) {
            if (event.error === "not-allowed") {
                frappe.msgprint(
                    __("Please allow microphone permission in your browser.")
                );
            } else if (event.error === "no-speech") {
                frappe.msgprint(
                    __("No speech detected. Please speak again.")
                );
            } else if (event.error !== "aborted") {
                frappe.msgprint(
                    __("Voice input failed: {0}", [
                        event.error || "Unknown error"
                    ])
                );
            }
        };

        // Reset button after recognition ends
        recognition.onend = function () {
            resetMic();
        };

        // ---------------------------------------------
        // Start microphone
        // ---------------------------------------------

        try {
            recognition.start();
        } catch (error) {
            console.error("Microphone Start Error:", error);
            resetMic();

            frappe.msgprint(
                __("Could not start the microphone. Please try again.")
            );
        }
    });
}


function set_latest_item_row(frm) {
    const items = frm.doc.items || [];
    const active = frm._ai_active_item_row;

    if (active && locals[active.cdt]?.[active.cdn]) {
        return;
    }

    const lastRow = items[items.length - 1];

    frm._ai_active_item_row = lastRow
        ? { cdt: lastRow.doctype, cdn: lastRow.name }
        : null;
}

function attach_item_row_tracking(frm) {
    const grid = frm.fields_dict.items?.grid;
    if (!grid?.wrapper) return;

    const $grid = $(grid.wrapper);
    $grid.off("click.ai_active_item_row");

    $grid.on("click.ai_active_item_row", ".grid-row", function () {
        const $clickedRow = $(this);

        if ($clickedRow.hasClass("grid-heading-row")) return;

        let cdn = $clickedRow.attr("data-name");

        if (!cdn) {
            const matchedGridRow = (grid.grid_rows || []).find(gr => {
                const $wrapper = $(gr.wrapper);
                return $wrapper.is($clickedRow) ||
                    $wrapper.find($clickedRow).length ||
                    $clickedRow.find($wrapper).length;
            });

            cdn = matchedGridRow?.doc?.name || matchedGridRow?.docname;
        }

        if (cdn && locals["Item Code Request Item"]?.[cdn]) {
            frm._ai_active_item_row = {
                cdt: "Item Code Request Item",
                cdn: cdn
            };
        }
    });
}
