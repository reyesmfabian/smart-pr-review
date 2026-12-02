package com.fabianreyes.smartprreview.auth

import com.fabianreyes.smartprreview.http.HttpError
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test

class GitHubAuthTest {
    @Test
    fun signInStoresTheTrimmedTokenAndAuthorizesWithIt() {
        val secrets = MemorySecrets()
        val auth = GitHubAuth(secrets, prompt = { "  tok " })
        assertFalse(auth.isSignedIn())
        assertEquals(401, assertThrows(HttpError::class.java) { auth.authorization() }.status)
        auth.signIn(force = false)
        assertEquals("tok", secrets.map["smartPrReview.github.pat"])
        assertEquals("Bearer tok", auth.authorization())
    }

    @Test
    fun anEmptyAnswerRemovesTheTokenAndCancelKeepsIt() {
        val secrets = MemorySecrets()
        var answer: String? = "tok"
        val auth = GitHubAuth(secrets, prompt = { answer })
        auth.signIn(force = true)
        answer = null
        auth.signIn(force = true)
        assertEquals("Bearer tok", auth.authorization())
        answer = " "
        auth.signIn(force = true)
        assertFalse(auth.isSignedIn())
    }
}
