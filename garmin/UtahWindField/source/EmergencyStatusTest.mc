using Toybox.Lang;
using Toybox.Test;

(:test)
function emergencyOnlyServerAcceptanceCounts(logger as Test.Logger) as Lang.Boolean {
    var accepted = { "status" => "armed_and_sent", "contacts_accepted" => 1, "contacts_total" => 2 };
    Test.assert(EmergencyStatus.isAccepted(200, accepted));
    Test.assert(!EmergencyStatus.isAccepted(200, null));
    Test.assert(!EmergencyStatus.isAccepted(200, "armed_and_sent"));
    Test.assert(!EmergencyStatus.isAccepted(200, { "status" => "queued", "contacts_accepted" => 1 }));
    Test.assert(!EmergencyStatus.isAccepted(200, { "status" => "armed_and_sent" }));
    Test.assert(!EmergencyStatus.isAccepted(200, { "status" => "armed_and_sent", "contacts_accepted" => 0 }));
    Test.assert(!EmergencyStatus.isAccepted(200, { "status" => "armed_and_sent", "contacts_accepted" => "1" }));
    Test.assert(!EmergencyStatus.isAccepted(200, { "msg" => "Contacts alerted" }));

    var codes = [-1, -2, -3, -104, -300, -400, 0, 201, 400, 401, 403, 404, 429, 500, 503] as Lang.Array<Lang.Number>;
    for (var i = 0; i < codes.size(); i++) {
        logger.debug("code " + codes[i]);
        Test.assert(!EmergencyStatus.isAccepted(codes[i], accepted));
        Test.assert(EmergencyStatus.failureReason(codes[i]).length() > 0);
    }
    return true;
}

(:test)
function emergencyLastKnownPositionIsNotAFix(logger as Test.Logger) as Lang.Boolean {
    Test.assert(!EmergencyStatus.isValidFix(null));
    Test.assert(!EmergencyStatus.isValidFix(0));
    Test.assert(!EmergencyStatus.isValidFix(1));
    Test.assert(EmergencyStatus.isValidFix(2));
    Test.assert(EmergencyStatus.isValidFix(4));
    return true;
}
