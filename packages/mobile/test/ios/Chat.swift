import XCTest

final class Chat: XCTestCase {
    @MainActor
    func testRemoteChat() async throws {
        continueAfterFailure = false
        let control = try XCTUnwrap(ProcessInfo.processInfo.environment["CONTROL_URL"])
        let seed = try XCTUnwrap(ProcessInfo.processInfo.environment["CREATE_CHAT_URL"])
        let fixture = try XCTUnwrap(URL(string: seed))
        XCTAssertTrue(control.hasPrefix("http://127.0.0.1:"))
        let dev = XCUIApplication(bundleIdentifier: "app.unimux.mobile.dev")
        let official = XCUIApplication(bundleIdentifier: "app.unimux.mobile")
        for app in [dev, official] {
            app.launchEnvironment["TS_CONTROL_URL"] = control
        }
        var app = dev

        func tap(_ label: String) {
            let button = app.buttons[label].firstMatch
            XCTAssertTrue(button.exists || button.waitForExistence(timeout: 20), "Missing " + label)
            button.tap()
        }

        func connect(to host: String, excluding other: String) {
            app.launch()
            tap("Set up Tailscale")
            let toggle = app.switches["Use Tailscale"]
            XCTAssertTrue(toggle.waitForExistence(timeout: 5))
            // The native web view can fill the screen even when the page is inset twice.
            let sheet = app.otherElements.matching(NSPredicate(format: "label BEGINSWITH 'Settings,'")).firstMatch
            XCTAssertEqual(sheet.frame.maxY, app.frame.maxY, accuracy: 1)
            toggle.tap()
            XCTAssertTrue(app.staticTexts["Hosts"].waitForExistence(timeout: 25))
            XCTAssertTrue(app.staticTexts[host].waitForExistence(timeout: 25))
            XCTAssertFalse(app.staticTexts[other].exists)
            tap("Done")
            tap("Start a chat")
        }
        func send(_ text: String) {
            // typeText can switch to a hardware keyboard, moving Send during the tap.
            let keyboard = app.keyboards.firstMatch
            XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
            XCTAssertFalse(app.buttons["Previous"].exists, "Unexpected web form toolbar")
            for letter in text {
                keyboard.keys.matching(NSPredicate(format: "label ==[c] %@", String(letter))).firstMatch.tap()
            }
            XCTAssertTrue(app.buttons["Back to chats"].isHittable)
            let submit = app.buttons["Send"].firstMatch
            XCTAssertTrue(submit.isHittable)
            let model = app.webViews.firstMatch.descendants(matching: .any)
                .matching(NSPredicate(format: "label CONTAINS %@", app === dev ? "Laptop One" : "Studio One")).firstMatch
            XCTAssertTrue(model.isHittable, app.webViews.firstMatch.debugDescription)
            XCTAssertGreaterThanOrEqual(model.frame.minY, submit.frame.maxY)
            XCTAssertLessThan(model.frame.maxY, keyboard.frame.minY)
            let draft = app.textViews.firstMatch.value as? String
            submit.press(forDuration: 0.75)
            XCTAssertEqual(app.textViews.firstMatch.value as? String, draft)
            XCTAssertTrue(submit.isEnabled)
            XCTAssertTrue(keyboard.exists)
            submit.tap()
        }
        func reply(_ text: String) -> XCUIElement {
            app.staticTexts.matching(NSPredicate(format: "label ENDSWITH[c] %@", text)).firstMatch
        }
        connect(to: "laptop", excluding: "studio")
        let message = app.textViews.firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        func changeModel(from: String, to: String, typing: Bool) {
            func model(_ name: String) -> XCUIElement {
                app.webViews.firstMatch.descendants(matching: .any)
                    .matching(NSPredicate(format: "label CONTAINS %@", "Laptop " + name)).firstMatch
            }
            XCTAssertTrue(model(from).isHittable, app.webViews.firstMatch.debugDescription)
            model(from).tap()
            XCTAssertTrue(model(to).waitForExistence(timeout: 5), app.webViews.firstMatch.debugDescription)
            XCTAssertEqual(app.keyboards.firstMatch.exists, typing)
            model(to).tap()
            XCTAssertTrue(model(from).waitForNonExistence(timeout: 5), app.webViews.firstMatch.debugDescription)
            XCTAssertTrue(model(to).isHittable)
            XCTAssertEqual(app.keyboards.firstMatch.exists, typing)
        }
        changeModel(from: "One", to: "Two", typing: true)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)).tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        changeModel(from: "Two", to: "One", typing: false)
        tap("Attach files")
        XCTAssertTrue(app.buttons["Photo Library"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Choose Files"].exists)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.82, dy: 0.26)).tap()
        message.tap()
        send("hi")
        let devReply = reply("Laptop received hi")
        XCTAssertTrue(devReply.waitForExistence(timeout: 15), app.debugDescription)

        // With no history to scroll, the drag must not pan the host web view.
        let keyboard = app.keyboards.firstMatch
        if !keyboard.exists { message.tap() }
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        let back = app.buttons["Back to chats"]
        let headerY = back.frame.minY
        let replyY = devReply.frame.minY
        let web = app.webViews.firstMatch
        // Resizing the backing view to the keyboard exposes the host between WebKit paints.
        XCTAssertEqual(web.frame, app.frame)
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.18))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.40))
        end.press(forDuration: 0.07, thenDragTo: start)
        start.press(forDuration: 0.07, thenDragTo: end)
        XCTAssertEqual(back.frame.minY, headerY, accuracy: 2)
        XCTAssertEqual(devReply.frame.minY, replyY, accuracy: 2)
        XCTAssertTrue(keyboard.exists)
        message.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.07, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.72)))
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        XCTAssertEqual(web.frame, app.frame)
        XCTAssertEqual(back.frame.minY, headerY, accuracy: 2)
        XCTAssertEqual(devReply.frame.minY, replyY, accuracy: 2)
        XCTAssertTrue(back.isHittable)

        // Losing only the existing socket leaves discovery and iOS connectivity intact.
        let (handoff, _) = try await URLSession.shared.data(from: fixture.appendingPathComponent("handoff"))
        XCTAssertEqual(handoff, Data("ready".utf8))
        XCTAssertTrue(reply("Laptop received after handoff").waitForExistence(timeout: 26), app.debugDescription)
        XCTAssertTrue(devReply.exists)
        XCTAssertEqual(back.frame.minY, headerY, accuracy: 2)

        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(devReply.waitForExistence(timeout: 20))
        app.terminate()

        app = official
        connect(to: "studio", excluding: "laptop")
        let second = app.textViews.firstMatch
        XCTAssertTrue(second.waitForExistence(timeout: 10))
        if !app.keyboards.firstMatch.exists { second.tap() }
        send("go")
        let officialReply = reply("Studio received go")
        XCTAssertTrue(officialReply.waitForExistence(timeout: 15), app.debugDescription)
        app.terminate()

        app = dev
        app.launch()
        XCTAssertTrue(devReply.waitForExistence(timeout: 30))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.025, dy: 0.45))
            .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.78, dy: 0.54)))
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5))
        tap("Search chats")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
            .press(forDuration: 0.07, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.93)))
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        tap("Cancel")
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        let incoming = app.buttons.matching(NSPredicate(format: "label CONTAINS[c] 'checkout'")).firstMatch
        let (data, _) = try await URLSession.shared.data(from: fixture)
        XCTAssertEqual(data, Data("ready".utf8))
        XCTAssertTrue(incoming.waitForExistence(timeout: 4), app.debugDescription)
        let restingFrame = incoming.frame
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.42))
            .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.78)))
        XCTAssertTrue(incoming.wait(for: \.frame, toEqual: restingFrame, timeout: 5))
        incoming.tap()
        XCTAssertTrue(app.buttons["Back to chats"].waitForExistence(timeout: 5))
        XCTAssertTrue(reply("End of history").waitForExistence(timeout: 10))
        message.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        // Start inside the scrollable transcript, then cross the top of the keyboard.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.36))
            .press(forDuration: 0.07, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.93)))
        XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.31))
            .press(forDuration: 0.08, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.32)))
        XCTAssertTrue(back.isHittable)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.15, dy: 0.32))
            .press(forDuration: 0.08, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.31)))
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5))
        tap("Settings")
        let heading = app.staticTexts["Settings"].firstMatch
        XCTAssertTrue(heading.waitForExistence(timeout: 5))
        heading.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.24, dy: 0.95)))
        XCTAssertTrue(app.buttons["Done"].waitForNonExistence(timeout: 5))
        tap("Settings")
        tap("Sign out")
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 10))
        tap("Done")
        XCTAssertTrue(app.buttons["Set up Tailscale"].waitForExistence(timeout: 8))
        official.launch()
        XCTAssertTrue(officialReply.waitForExistence(timeout: 30))
    }
}
