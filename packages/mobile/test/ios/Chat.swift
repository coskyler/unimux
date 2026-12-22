import XCTest

final class Chat: XCTestCase {
    func testRemoteChat() throws {
        continueAfterFailure = false
        let control = try XCTUnwrap(ProcessInfo.processInfo.environment["CONTROL_URL"])
        XCTAssertTrue(control.hasPrefix("http://127.0.0.1:"))
        let app = XCUIApplication(bundleIdentifier: "app.unimux.mobile")
        app.launchEnvironment["TS_CONTROL_URL"] = control
        app.launch()

        func tap(_ label: String) {
            let button = app.buttons[label].firstMatch
            XCTAssertTrue(button.waitForExistence(timeout: 20), "Missing " + label)
            button.tap()
        }

        tap("Set up Tailscale")
        let toggle = app.switches["Use Tailscale"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 5))
        toggle.tap()
        XCTAssertTrue(app.staticTexts["Hosts"].waitForExistence(timeout: 25))
        tap("Done")
        tap("Start a chat")
        let message = app.textViews.firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 10), app.debugDescription)
        tap("Attach files")
        XCTAssertTrue(app.buttons["Photo Library"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Choose Files"].exists)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.82, dy: 0.26)).tap()
        message.tap()
        message.typeText("hello")
        XCTAssertTrue(app.buttons["Back to chats"].isHittable)
        XCTAssertTrue(app.buttons["Send"].isHittable)
        tap("Send")
        let reply = app.staticTexts.matching(NSPredicate(format: "label ENDSWITH %@", "received hello")).firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 15), app.debugDescription)

        XCUIDevice.shared.press(.home)
        app.activate()
        XCTAssertTrue(reply.waitForExistence(timeout: 20))
        app.terminate()
        app.launch()
        XCTAssertTrue(reply.waitForExistence(timeout: 30))
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.025, dy: 0.45))
            .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.78, dy: 0.45)))
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5))
        tap("Settings")
        tap("Sign out")
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 10))
        tap("Done")
        XCTAssertTrue(app.buttons["Set up Tailscale"].waitForExistence(timeout: 8))
    }
}
